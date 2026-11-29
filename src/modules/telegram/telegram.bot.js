/**
 * Admin Telegram bot (long polling, no extra dependencies).
 * Only user IDs listed in TELEGRAM_ADMIN_IDS can use it; everyone else is ignored.
 * All order / payment / store actions go through the same services as the dashboard.
 */
const mongoose = require('mongoose');
const tg = require('./telegram.service');
const Order = require('../orders/order.model');
const Product = require('../products/product.model');
const User = require('../users/user.model');
const OrderService = require('../orders/order.service');
const SettingsService = require('../settings/settings.service');
const financeService = require('../finance/finance.service');
const logger = require('../../utils/helpers/logger');

const { esc, money, send, call, STATUS, statusByCode, TRANSITIONS, ACTION_LABEL } = tg;

const PAGE = 8;
const pending = new Map(); // chatId -> { type: 'search' } | { type: 'price', productId, size }
// Actions that move money or stock ask for a second tap
const NEEDS_CONFIRM = ['cancelled', 'returned_from_shipping', 'delivered'];

const MENU = {
  keyboard: [
    [{ text: '📦 الطلبات' }, { text: '🛍 المنتجات' }],
    [{ text: '💰 الإيرادات' }, { text: '⚙️ المتجر' }],
    [{ text: '🔍 بحث عن طلب' }]
  ],
  resize_keyboard: true,
  is_persistent: true
};

/** Edit the message a button belongs to, or send a new one. */
const show = async (ctx, text, markup) => {
  if (ctx.messageId) {
    try {
      return await call('editMessageText', {
        chat_id: ctx.chatId,
        message_id: ctx.messageId,
        text,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        ...(markup ? { reply_markup: markup } : {})
      });
    } catch (err) {
      if (/not modified/i.test(err.message)) return null;
    }
  }
  return send(ctx.chatId, text, markup);
};

const actingAdmin = async () => {
  const admin = await User.findOne({ role: { $in: ['superadmin', 'admin'] } }).select('_id name role');
  return { _id: admin?._id || null, role: admin?.role || 'admin', viaTelegram: true };
};

// ---------------------------------------------------------------- orders
const ordersMenu = async (ctx) => {
  const counts = await Order.aggregate([{ $group: { _id: '$orderStatus', n: { $sum: 1 } } }]);
  const map = Object.fromEntries(counts.map((c) => [c._id, c.n]));
  const total = counts.reduce((a, c) => a + c.n, 0);
  const buttons = Object.entries(STATUS).map(([key, s]) => ({
    text: `${s.icon} ${s.label} (${map[key] || 0})`,
    callback_data: `ol:${s.code}:0`
  }));
  const rows = [];
  for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
  rows.push([{ text: `📋 كل الطلبات (${total})`, callback_data: 'ol:all:0' }]);
  return show(ctx, '<b>📦 الطلبات</b>\nاختار الحالة:', { inline_keyboard: rows });
};

const orderRow = (o) => [
  {
    text: `${STATUS[o.orderStatus]?.icon || '•'} #${o.orderNumber} — ${o.customer?.name || o.customerPhone || ''} — ${Math.round(o.total)}`,
    callback_data: `o:${o._id}`
  }
];

const orderList = async (ctx, code, page) => {
  const status = code === 'all' ? null : statusByCode(code);
  const filter = status ? { orderStatus: status } : {};
  const [orders, total] = await Promise.all([
    Order.find(filter).populate('customer', 'name').sort({ createdAt: -1 }).skip(page * PAGE).limit(PAGE),
    Order.countDocuments(filter)
  ]);
  const nav = [];
  if (page > 0) nav.push({ text: '⬅️ السابق', callback_data: `ol:${code}:${page - 1}` });
  if ((page + 1) * PAGE < total) nav.push({ text: 'التالي ➡️', callback_data: `ol:${code}:${page + 1}` });
  const rows = orders.map(orderRow);
  if (nav.length) rows.push(nav);
  rows.push([{ text: '🔙 رجوع', callback_data: 'orders' }]);
  const title = status ? STATUS[status].label : 'كل الطلبات';
  return show(ctx, `<b>${title}</b> — ${total} طلب${total ? '' : '\nلا توجد طلبات.'}`, { inline_keyboard: rows });
};

const orderCard = async (ctx, id, note = '') => {
  if (!mongoose.Types.ObjectId.isValid(id)) return show(ctx, 'طلب غير صالح.');
  const order = await tg.loadOrder(id);
  if (!order) return show(ctx, 'الطلب غير موجود (ربما اتحذف).');
  return show(ctx, `${note ? `${note}\n\n` : ''}${tg.formatOrder(order)}`, tg.orderKeyboard(order));
};

/** Button "st:<to>:<from>:<id>" (confirmed=true after the second tap) */
const changeStatus = async (ctx, toCode, fromCode, id, confirmed) => {
  const to = statusByCode(toCode);
  const from = statusByCode(fromCode);
  if (!to || !from || !mongoose.Types.ObjectId.isValid(id)) return null;
  const order = await tg.loadOrder(id);
  if (!order) return show(ctx, 'الطلب غير موجود.');
  // Old buttons must not act on an order that has moved on since
  if (order.orderStatus !== from || !TRANSITIONS[from].includes(to)) {
    return orderCard(ctx, id, '⚠️ حالة الطلب اتغيرت، دي الحالة الحالية.');
  }
  if (NEEDS_CONFIRM.includes(to) && !confirmed) {
    const extra =
      to === 'cancelled'
        ? '\nالمخزون المخصوم هيرجع.'
        : to === 'returned_from_shipping'
          ? '\nتكلفة الشحن هتتحسب بالقيم الافتراضية (تعديلها وفحص المرتجع من الداش بورد).'
          : '';
    return show(ctx, `تأكيد تغيير طلب <b>#${esc(order.orderNumber)}</b> إلى <b>${STATUS[to].label}</b>؟${extra}`, {
      inline_keyboard: [
        [
          { text: `نعم، ${ACTION_LABEL[to]}`, callback_data: `ok:${toCode}:${fromCode}:${id}` },
          { text: 'لا، رجوع', callback_data: `o:${id}` }
        ]
      ]
    });
  }
  await OrderService.updateOrderStatus(id, { orderStatus: to, notes: 'Updated from Telegram bot' }, await actingAdmin());
  return orderCard(ctx, id, `✔️ تم التغيير إلى: ${STATUS[to].label}`);
};

const verifyPayment = async (ctx, id, confirmed) => {
  if (!mongoose.Types.ObjectId.isValid(id)) return null;
  const order = await tg.loadOrder(id);
  if (!order) return show(ctx, 'الطلب غير موجود.');
  // Verifying twice would credit the cash account twice
  if (order.paymentStatus === 'paid' || order.orderStatus === 'cancelled') {
    return orderCard(ctx, id, '⚠️ لا يمكن تأكيد الدفع لهذا الطلب (مدفوع بالفعل أو ملغي).');
  }
  if (!confirmed) {
    return show(
      ctx,
      `تأكيد استلام <b>${money(order.total)}</b> للطلب <b>#${esc(order.orderNumber)}</b>؟\nالمبلغ هيتضاف للخزينة المناسبة لطريقة الدفع.`,
      {
        inline_keyboard: [
          [
            { text: 'نعم، استلمت المبلغ', callback_data: `payok:${id}` },
            { text: 'لا، رجوع', callback_data: `o:${id}` }
          ]
        ]
      }
    );
  }
  await OrderService.verifyOrderPayment(id, { notes: 'Verified from Telegram bot' }, await actingAdmin());
  return orderCard(ctx, id, '✔️ تم تأكيد الدفع.');
};

const searchOrders = async (ctx, query) => {
  const clean = query.replace(/^#/, '').trim();
  if (clean.length < 3) return send(ctx.chatId, 'اكتب ٣ أحرف أو أرقام على الأقل.');
  const rx = new RegExp(clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  const digits = clean.replace(/\D/g, '').replace(/^0/, '');
  const or = [{ orderNumber: rx }, { customerPhone: rx }];
  if (digits.length >= 6) or.push({ customerPhone: new RegExp(digits) });
  const orders = await Order.find({ $or: or }).populate('customer', 'name').sort({ createdAt: -1 }).limit(10);
  if (!orders.length) return send(ctx.chatId, 'لا توجد نتائج.');
  return send(ctx.chatId, `<b>نتائج البحث (${orders.length})</b>`, { inline_keyboard: orders.map(orderRow) });
};

// ---------------------------------------------------------------- products
const productList = async (ctx, page = 0) => {
  const [products, total] = await Promise.all([
    Product.find().select('name active preOrder').sort({ name: 1 }).skip(page * PAGE).limit(PAGE),
    Product.countDocuments()
  ]);
  const rows = products.map((p) => [
    { text: `${p.active ? '🟢' : '⚪️'} ${p.name}${p.preOrder?.enabled ? ' ⏳' : ''}`, callback_data: `p:${p._id}` }
  ]);
  const nav = [];
  if (page > 0) nav.push({ text: '⬅️ السابق', callback_data: `pl:${page - 1}` });
  if ((page + 1) * PAGE < total) nav.push({ text: 'التالي ➡️', callback_data: `pl:${page + 1}` });
  if (nav.length) rows.push(nav);
  return show(ctx, `<b>🛍 المنتجات</b> — ${total}\n🟢 معروض  ⚪️ مخفي  ⏳ طلب مسبق`, { inline_keyboard: rows });
};

const productCard = async (ctx, id, note = '') => {
  if (!mongoose.Types.ObjectId.isValid(id)) return show(ctx, 'منتج غير صالح.');
  const p = await Product.findById(id);
  if (!p) return show(ctx, 'المنتج غير موجود.');
  const text = [
    note || null,
    `<b>${esc(p.name)}</b>`,
    p.active ? '🟢 معروض بالمتجر' : '⚪️ مخفي',
    p.preOrder?.enabled ? '⏳ طلب مسبق: مفعل' : 'طلب مسبق: متوقف',
    '',
    ...p.variants.map((v) => `• ${esc(v.size)}: ${money(v.price)}`),
    '',
    `🧴 السائل المتاح: ${Math.round(p.finishedLiquidGrams || 0)} جم`
  ]
    .filter((l) => l !== null)
    .join('\n');
  const priceButtons = p.variants.map((v, i) => ({ text: `✏️ سعر ${v.size}`, callback_data: `pp:${i}:${p._id}` }));
  const rows = [
    [{ text: p.active ? '⚪️ إخفاء من المتجر' : '🟢 إظهار بالمتجر', callback_data: `pa:${p.active ? 0 : 1}:${p._id}` }],
    [{ text: p.preOrder?.enabled ? 'إيقاف الطلب المسبق' : '⏳ تفعيل الطلب المسبق', callback_data: `po:${p.preOrder?.enabled ? 0 : 1}:${p._id}` }]
  ];
  for (let i = 0; i < priceButtons.length; i += 3) rows.push(priceButtons.slice(i, i + 3));
  rows.push([{ text: '🔙 المنتجات', callback_data: 'pl:0' }]);
  return show(ctx, text, { inline_keyboard: rows });
};

const setProductFlag = async (ctx, field, value, id) => {
  if (!mongoose.Types.ObjectId.isValid(id)) return null;
  await Product.updateOne({ _id: id }, { $set: { [field]: value } });
  return productCard(ctx, id, '✔️ تم الحفظ.');
};

const askPrice = async (ctx, index, id) => {
  const p = mongoose.Types.ObjectId.isValid(id) ? await Product.findById(id) : null;
  const v = p?.variants?.[index];
  if (!v) return show(ctx, 'المقاس غير موجود.');
  pending.set(ctx.chatId, { type: 'price', productId: id, size: v.size });
  return send(ctx.chatId, `اكتب السعر الجديد لـ <b>${esc(p.name)} ${esc(v.size)}</b> (الحالي ${money(v.price)}).\nأو ابعت /cancel`);
};

const savePrice = async (ctx, state, text) => {
  const normalized = text.replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).trim();
  const price = Number(normalized);
  if (!Number.isInteger(price) || price <= 0 || price > 1000000) {
    return send(ctx.chatId, 'اكتب رقم صحيح أكبر من صفر، أو /cancel');
  }
  const p = await Product.findById(state.productId);
  const v = p?.variants?.find((x) => x.size === state.size);
  pending.delete(ctx.chatId);
  if (!v) return send(ctx.chatId, 'المنتج أو المقاس لم يعد موجوداً.');
  v.price = price;
  await p.save();
  return productCard(ctx, state.productId, `✔️ سعر ${esc(state.size)} بقى ${money(price)}`);
};

// ---------------------------------------------------------------- revenue & store
const PERIODS = { today: 'اليوم', yesterday: 'أمس', this_week: 'هذا الأسبوع', this_month: 'هذا الشهر', last_month: 'الشهر الماضي', all: 'الكل' };

const periodKeyboard = () => {
  const buttons = Object.entries(PERIODS).map(([k, label]) => ({ text: label, callback_data: `rv:${k}` }));
  const rows = [];
  for (let i = 0; i < buttons.length; i += 3) rows.push(buttons.slice(i, i + 3));
  return { inline_keyboard: rows };
};

const revenue = async (ctx, preset = 'today') => {
  if (!PERIODS[preset]) return null;
  const { summary: s, cashBalances, outstanding } = await financeService.getFinanceOverview({ preset });
  const accounts = (cashBalances.accounts || []).map((a) => `• ${esc(a.name)}: ${money(a.balance)}`).join('\n');
  const text = [
    `<b>💰 الإيرادات — ${PERIODS[preset]}</b>`,
    '',
    `🧾 عدد الطلبات: ${s.totalOrdersCount}`,
    `💵 إجمالي المبيعات: <b>${money(s.grossSales)}</b>`,
    `📦 تكلفة البضاعة: ${money(s.cogs)}`,
    `📈 مجمل الربح: ${money(s.grossProfit)}`,
    `🧰 مصاريف التشغيل: ${money(s.operatingExpenses)}`,
    `🚚 الشحن والنقل: ${money(s.shippingAndTransportExpenses)}`,
    `✅ <b>صافي الربح: ${money(s.netProfit)}</b>`,
    s.returnedOrdersCount ? `↩️ مرتجعات: ${s.returnedOrdersCount}` : null,
    '',
    `🏦 <b>الخزائن: ${money(cashBalances.total)}</b>`,
    accounts || null,
    `⏳ مستحقات على العملاء: ${money(outstanding.customerPayments)}`
  ]
    .filter((l) => l !== null)
    .join('\n');
  return show(ctx, text, periodKeyboard());
};

const storeCard = async (ctx, note = '') => {
  const settings = await SettingsService.getSettings();
  const paused = !!settings.storeStatus?.paused;
  return show(
    ctx,
    `${note ? `${note}\n\n` : ''}<b>⚙️ حالة المتجر</b>\n${paused ? '⛔️ متوقف: لا يستقبل طلبات' : '🟢 يعمل ويستقبل الطلبات'}`,
    {
      inline_keyboard: [
        [{ text: paused ? '🟢 تشغيل المتجر' : '⛔️ إيقاف المتجر مؤقتاً', callback_data: `store:${paused ? 'run' : 'pause'}` }],
        [{ text: '🔄 تحديث', callback_data: 'store' }]
      ]
    }
  );
};

const setStore = async (ctx, action, confirmed) => {
  const paused = action === 'pause';
  if (paused && !confirmed) {
    return show(ctx, 'إيقاف المتجر؟ الزوار هيشوفوا صفحة "متوقف مؤقتاً" ومش هيقدروا يطلبوا.', {
      inline_keyboard: [[{ text: 'نعم، إيقاف', callback_data: 'storeok:pause' }, { text: 'لا، رجوع', callback_data: 'store' }]]
    });
  }
  await SettingsService.updateSettings({ storeStatus: { paused } });
  return storeCard(ctx, paused ? '✔️ تم إيقاف المتجر.' : '✔️ تم تشغيل المتجر.');
};

// ---------------------------------------------------------------- routing
const handleMessage = async (message) => {
  const ctx = { chatId: message.chat.id };
  const text = (message.text || '').trim();
  if (!text) return null;

  const commands = {
    '/start': 'start', '/menu': 'start',
    '/orders': 'orders', '📦 الطلبات': 'orders',
    '/products': 'products', '🛍 المنتجات': 'products',
    '/revenue': 'revenue', '💰 الإيرادات': 'revenue',
    '/store': 'store', '⚙️ المتجر': 'store',
    '/search': 'search', '🔍 بحث عن طلب': 'search',
    '/cancel': 'cancel'
  };
  const cmd = commands[text];
  if (cmd) pending.delete(ctx.chatId);

  if (cmd === 'start') return send(ctx.chatId, 'أهلاً 👋 دي لوحة تحكم <b>M20</b>.\nاختار من القائمة، وهيوصلك إشعار مع كل طلب جديد.', MENU);
  if (cmd === 'orders') return ordersMenu(ctx);
  if (cmd === 'products') return productList(ctx, 0);
  if (cmd === 'revenue') return revenue(ctx, 'today');
  if (cmd === 'store') return storeCard(ctx);
  if (cmd === 'cancel') return send(ctx.chatId, 'تم الإلغاء.', MENU);
  if (cmd === 'search') {
    pending.set(ctx.chatId, { type: 'search' });
    return send(ctx.chatId, 'اكتب رقم الطلب أو رقم موبايل العميل:');
  }

  const state = pending.get(ctx.chatId);
  if (state?.type === 'price') return savePrice(ctx, state, text);
  if (state?.type === 'search') {
    pending.delete(ctx.chatId);
    return searchOrders(ctx, text);
  }
  return searchOrders(ctx, text);
};

const handleCallback = async (query) => {
  const ctx = { chatId: query.message.chat.id, messageId: query.message.message_id };
  const [action, a, b, c] = String(query.data || '').split(':');
  pending.delete(ctx.chatId);
  switch (action) {
    case 'orders': return ordersMenu(ctx);
    case 'ol': return orderList(ctx, a, Math.max(0, parseInt(b, 10) || 0));
    case 'o': return orderCard(ctx, a);
    case 'st': return changeStatus(ctx, a, b, c, false);
    case 'ok': return changeStatus(ctx, a, b, c, true);
    case 'pay': return verifyPayment(ctx, a, false);
    case 'payok': return verifyPayment(ctx, a, true);
    case 'pl': return productList(ctx, Math.max(0, parseInt(a, 10) || 0));
    case 'p': return productCard(ctx, a);
    case 'pa': return setProductFlag(ctx, 'active', a === '1', b);
    case 'po': return setProductFlag(ctx, 'preOrder.enabled', a === '1', b);
    case 'pp': return askPrice(ctx, parseInt(a, 10), b);
    case 'rv': return revenue(ctx, a);
    case 'store': return a ? setStore(ctx, a, false) : storeCard(ctx);
    case 'storeok': return setStore(ctx, a, true);
    default: return null;
  }
};

const handleUpdate = async (update) => {
  const from = update.message?.from || update.callback_query?.from;
  // Hard gate: only listed admins, and only in private chats
  const chat = update.message?.chat || update.callback_query?.message?.chat;
  if (!from || !tg.isAdminId(from.id) || chat?.type !== 'private') return;

  try {
    if (update.callback_query) {
      await call('answerCallbackQuery', { callback_query_id: update.callback_query.id }).catch(() => {});
      await handleCallback(update.callback_query);
    } else if (update.message) {
      await handleMessage(update.message);
    }
  } catch (err) {
    logger.warn(`[TELEGRAM] Action failed: ${tg.redact(err.message)}`);
    await send(chat.id, `⚠️ حصل خطأ: ${esc(tg.redact(err.message))}`).catch(() => {});
  }
};

let running = false;

const poll = async () => {
  let offset = 0;
  while (running) {
    try {
      const updates = await call('getUpdates', { offset, timeout: 30, allowed_updates: ['message', 'callback_query'] }, 40000);
      for (const update of updates) {
        offset = update.update_id + 1;
        await handleUpdate(update); // sequential: a double tap cannot run an action twice in parallel
      }
    } catch (err) {
      if (!running) break;
      logger.warn(`[TELEGRAM] Polling error: ${tg.redact(err.message)}`);
      await new Promise((r) => setTimeout(r, err.code === 409 ? 15000 : 5000));
    }
  }
};

const startTelegramBot = async () => {
  if (!tg.isConfigured()) {
    logger.info('[TELEGRAM] Bot disabled (TELEGRAM_BOT_TOKEN / TELEGRAM_ADMIN_IDS not set).');
    return;
  }
  try {
    const me = await call('getMe');
    await call('deleteWebhook');
    await call('setMyCommands', {
      commands: [
        { command: 'menu', description: 'القائمة الرئيسية' },
        { command: 'orders', description: 'الطلبات' },
        { command: 'products', description: 'المنتجات' },
        { command: 'revenue', description: 'الإيرادات' },
        { command: 'store', description: 'تشغيل / إيقاف المتجر' },
        { command: 'search', description: 'بحث عن طلب' }
      ]
    });
    running = true;
    poll();
    logger.info(`[TELEGRAM] Admin bot @${me.username} started.`);
  } catch (err) {
    logger.warn(`[TELEGRAM] Bot could not start: ${tg.redact(err.message)}`);
  }
};

const stopTelegramBot = () => {
  running = false;
};

module.exports = { startTelegramBot, stopTelegramBot, handleUpdate };
