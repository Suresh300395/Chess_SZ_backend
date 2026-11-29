const express = require('express');
const router = express.Router();
const playerMappingController = require('../controllers/playerMappingController');
const { verifyToken, requireAdmin } = require('../Modules/authMiddleware');

router.get('/template', playerMappingController.getSampleTemplate);
router.get('/', verifyToken, requireAdmin, playerMappingController.getMappings);
router.post('/import', verifyToken, requireAdmin, playerMappingController.bulkImportMappings);
router.post('/sync', verifyToken, requireAdmin, playerMappingController.syncWithRegistrations);
router.delete('/university/:normalizedName', verifyToken, requireAdmin, playerMappingController.deleteUniversityMappings);
router.delete('/:id', verifyToken, requireAdmin, playerMappingController.deleteMapping);

module.exports = router;
