/**
 * Telegram transport + message formatting + order notifications.
 * Configured with TELEGRAM_BOT_TOKEN and TELEGRAM_ADMIN_IDS. Does nothing when unset.
 * The token is never logged.
 */
const Order = require('../orders/order.model');
const logger = require('../../utils/helpers/logger');

const getConfig = () => ({
  token: (process.env.TELEGRAM_BOT_TOKEN || '').trim(),
  adminIds: (process.env.TELEGRAM_ADMIN_IDS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
});

const isConfigured = () => {
  const { token, adminIds } = getConfig();
  return Boolean(token && adminIds.length);
};

const isAdminId = (id) => getConfig().adminIds.includes(String(id));

const redact = (text) => {
  const { token } = getConfig();
  return token ? String(text).split(token).join('***') : String(text);
};

/** Call a Telegram Bot API method. Throws on API errors. */
const call = async (method, params = {}, timeoutMs = 15000) => {
  const { token } = getConfig();
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
    signal: AbortSignal.timeout(timeoutMs)
  });
  const body = await res.json().catch(() => ({}));
  if (!body.ok) {
    const err = new Error(redact(body.description || `Telegram HTTP ${res.status}`));
    err.code = body.error_code || res.status;
    throw err;
  }
  return body.result;
};

const send = (chatId, text, replyMarkup) =>
  call('sendMessage', {
    chat_id: chatId,
    text,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    ...(replyMarkup ? { reply_markup: replyMarkup } : {})
  });

// ---------------------------------------------------------------- formatting
const esc = (v = '') => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const money = (n) => `${Math.round(Number(n) || 0).toLocaleString('en-US')} ج.م`;
const dateText = (d) =>
  d ? new Date(d).toLocaleString('en-GB', { timeZone: 'Africa/Cairo', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '-';

const STATUS = {
  pending: { code: 'pe', icon: '🕓', label: 'قيد الانتظار' },
  confirmed: { code: 'co', icon: '✅', label: 'مؤكد' },
  processing: { code: 'pr', icon: '🧪', label: 'جاري التجهيز' },
  shipped: { code: 'sh', icon: '🚚', label: 'جاري الشحن' },
  delivered: { code: 'de', icon: '🎉', label: 'تم التسليم' },
  cancelled: { code: 'ca', icon: '❌', label: 'ملغي' },
  returned_from_shipping: { code: 're', icon: '↩️', label: 'مرتجع من الشحن' }
};
const statusByCode = (code) => Object.keys(STATUS).find((k) => STATUS[k].code === code);

// Allowed moves from each status (also enforced by the bot before applying a button press)
const TRANSITIONS = {
  pending: ['confirmed', 'processing', 'cancelled'],
  confirmed: ['processing', 'shipped', 'cancelled'],
  processing: ['shipped', 'cancelled'],
  shipped: ['delivered', 'returned_from_shipping'],
  delivered: ['returned_from_shipping'],
  cancelled: ['confirmed'],
  returned_from_shipping: []
};
const ACTION_LABEL = {
  confirmed: '✅ تأكيد',
  processing: '🧪 تجهيز',
  shipped: '🚚 شحن',
  delivered: '🎉 تم التسليم',
  cancelled: '❌ إلغاء',
  returned_from_shipping: '↩️ مرتجع'
};

const PAYMENT = {
  cod: 'الدفع عند الاستلام',
  cash_on_delivery: 'الدفع عند الاستلام',
  vodafone_cash: 'فودافون كاش',
  instapay: 'إنستاباي',
  fawaterk: 'بوابة الدفع',
  card: 'بطاقة'
};
const PAY_STATUS = { pending: '⏳ غير مدفوع', paid: '💚 مدفوع', failed: '⚠️ فشل', refunded: '↩️ مسترد' };

const formatOrder = (order, title = '') => {
  const s = STATUS[order.orderStatus] || { icon: '•', label: order.orderStatus };
  const a = order.shippingAddress || {};
  const address =
    order.deliveryMethod === 'metro_pickup'
      ? `استلام مترو: ${order.metroPickup?.stationNameAr || order.metroPickup?.stationName || '-'}`
      : [a.governorate, a.city, a.street, a.buildingNumber].filter((x) => x && x !== '-').join('، ');
  const items = (order.items || [])
    .map((i) => `• ${esc(i.productName)} ${esc(i.size)} × ${i.quantity} — ${money(i.price * i.quantity)}${i.isPreOrder ? ' ⏳ طلب مسبق' : ''}`)
    .join('\n');
  return [
    title ? `<b>${esc(title)}</b>` : null,
    `<b>طلب #${esc(order.orderNumber)}</b> ${s.icon} ${s.label}`,
    `🗓 ${dateText(order.createdAt)}`,
    '',
    `👤 ${esc(order.customer?.name || 'عميل')}`,
    `📞 ${esc(order.customerPhone || order.customer?.phone || '-')}${order.customerPhone2 ? ` / ${esc(order.customerPhone2)}` : ''}`,
    `📍 ${esc(address || '-')}`,
    a.deliveryNotes ? `📝 ${esc(a.deliveryNotes)}` : null,
    '',
    items,
    '',
    order.discount > 0 ? `🏷 الخصم: ${money(order.discount)}` : null,
    `🚚 الشحن: ${money(order.shipping || order.metroPickupFee || 0)}`,
    `💰 <b>الإجمالي: ${money(order.total)}</b>`,
    `💳 ${esc(PAYMENT[order.paymentMethod] || order.paymentMethod)} — ${PAY_STATUS[order.paymentStatus] || esc(order.paymentStatus)}`,
    order.paymentProofUrl ? `🧾 <a href="${esc(order.paymentProofUrl)}">صورة إيصال الدفع</a>` : null
  ]
    .filter((l) => l !== null)
    .join('\n');
};

const orderKeyboard = (order) => {
  const id = String(order._id);
  const from = STATUS[order.orderStatus]?.code;
  const moves = (TRANSITIONS[order.orderStatus] || []).map((to) => ({
    text: ACTION_LABEL[to],
    callback_data: `st:${STATUS[to].code}:${from}:${id}`
  }));
  const rows = [];
  for (let i = 0; i < moves.length; i += 2) rows.push(moves.slice(i, i + 2));
  if (order.paymentStatus !== 'paid' && order.paymentStatus !== 'refunded' && order.orderStatus !== 'cancelled') {
    rows.push([{ text: '💳 تأكيد استلام الدفع', callback_data: `pay:${id}` }]);
  }
  rows.push([
    { text: '🔄 تحديث', callback_data: `o:${id}` },
    { text: '📦 القائمة', callback_data: 'orders' }
  ]);
  return { inline_keyboard: rows };
};

const loadOrder = (id) => Order.findById(id).populate('customer', 'name phone');

const broadcast = async (text, markup) => {
  for (const chatId of getConfig().adminIds) {
    try {
      await send(chatId, text, markup);
    } catch (err) {
      logger.warn(`[TELEGRAM] Could not notify admin chat (press /start in the bot): ${err.message}`);
    }
  }
};

// ---------------------------------------------------------------- notifications (never throw)
const notifyNewOrder = async (orderId, title = '🔔 طلب جديد') => {
  if (!isConfigured()) return;
  try {
    const order = await loadOrder(orderId);
    if (order) await broadcast(formatOrder(order, title), orderKeyboard(order));
  } catch (err) {
    logger.warn(`[TELEGRAM] New order notification failed: ${redact(err.message)}`);
  }
};

const notifyStatusChange = async (orderId, previousStatus) => {
  if (!isConfigured()) return;
  try {
    const order = await loadOrder(orderId);
    if (!order) return;
    const prev = STATUS[previousStatus]?.label || previousStatus;
    const next = STATUS[order.orderStatus]?.label || order.orderStatus;
    await broadcast(
      `📣 طلب <b>#${esc(order.orderNumber)}</b> اتغير من لوحة التحكم\n${prev} ⬅️ ${next}`,
      { inline_keyboard: [[{ text: 'عرض الطلب', callback_data: `o:${order._id}` }]] }
    );
  } catch (err) {
    logger.warn(`[TELEGRAM] Status notification failed: ${redact(err.message)}`);
  }
};

module.exports = {
  getConfig,
  isConfigured,
  isAdminId,
  redact,
  call,
  send,
  esc,
  money,
  dateText,
  STATUS,
  statusByCode,
  TRANSITIONS,
  ACTION_LABEL,
  formatOrder,
  orderKeyboard,
  loadOrder,
  notifyNewOrder,
  notifyStatusChange
};
