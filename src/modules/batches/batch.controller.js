const batchService = require('./batch.service');
const { sendResponse } = require('../../utils/responses/responseHandler');

const getAll = async (req, res, next) => {
  try {
    const batches = await batchService.getAllBatches(req.query);
    return sendResponse(res, 200, 'Batches retrieved successfully', batches);
  } catch (err) {
    next(err);
  }
};

const getById = async (req, res, next) => {
  try {
    const batch = await batchService.getBatchById(req.params.id);
    return sendResponse(res, 200, 'Batch retrieved successfully', batch);
  } catch (err) {
    next(err);
  }
};

const create = async (req, res, next) => {
  try {
    const batch = await batchService.createAndConfirmBatch(req.body, req.user?._id);
    return sendResponse(res, 201, 'Production batch created and confirmed successfully', batch);
  } catch (err) {
    next(err);
  }
};

const bottle = async (req, res, next) => {
  try {
    const batch = await batchService.convertBatchToFinishedProducts(req.params.id, req.body, req.user?._id);
    return sendResponse(res, 200, 'Batch successfully bottled into finished product inventory', batch);
  } catch (err) {
    next(err);
  }
};

const getLiquidInventory = async (req, res, next) => {
  try {
    const liquid = await batchService.getFinishedLiquidInventory();
    return sendResponse(res, 200, 'Finished liquid inventory retrieved successfully', liquid);
  } catch (err) {
    next(err);
  }
};

const update = async (req, res, next) => {
  try {
    const batch = await batchService.updateBatch(req.params.id, req.body, req.user?._id);
    return sendResponse(res, 200, 'Production batch updated successfully', batch);
  } catch (err) {
    next(err);
  }
};

const remove = async (req, res, next) => {
  try {
    const result = await batchService.deleteBatch(req.params.id, req.user?._id);
    return sendResponse(res, 200, 'Production batch deleted and stock reversed', result);
  } catch (err) {
    next(err);
  }
};

const cancel = async (req, res, next) => {
  try {
    const batch = await batchService.cancelBatch(req.params.id, req.body?.reason || '', req.user?._id);
    return sendResponse(res, 200, 'Production batch cancelled and stock reversed', batch);
  } catch (err) {
    next(err);
  }
};

module.exports = {
  update,
  remove,
  cancel,
  getAll,
  getById,
  create,
  bottle,
  getLiquidInventory
};
