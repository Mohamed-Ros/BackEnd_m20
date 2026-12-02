const express = require('express');
const router = express.Router();
const batchController = require('./batch.controller');
const { protect, restrictTo } = require('../../middleware/auth');

router.use(protect);
router.use(restrictTo('admin', 'staff'));

router.get('/liquid/inventory', batchController.getLiquidInventory);
router.get('/', batchController.getAll);
router.get('/:id', batchController.getById);
router.post('/', batchController.create);
router.post(['/:id/bottle', '/:id/bottling'], batchController.bottle);
router.post('/:id/cancel', batchController.cancel);
router.put('/:id', batchController.update);
router.patch('/:id', batchController.update);
router.delete('/:id', batchController.remove);


module.exports = router;
