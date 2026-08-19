const express = require('express');
const { body } = require('express-validator');
const multer = require('multer');
const path = require('path');
const { v4: uuidv4 } = require('uuid');
const router = express.Router();
const { authenticate } = require('../middleware/auth');
const {
  getProfile, updateProfile, changePassword, uploadAvatar,
  blockUser, reportUser, getSessionHistory
} = require('../controllers/userController');

// Multer config for avatar uploads
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, process.env.UPLOAD_DIR || 'uploads/avatars'),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, `avatar_${req.user.id}_${uuidv4()}${ext}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: (parseInt(process.env.MAX_FILE_SIZE_MB) || 5) * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowed = ['.jpg', '.jpeg', '.png', '.webp'];
    const ext = path.extname(file.originalname).toLowerCase();
    if (allowed.includes(ext)) cb(null, true);
    else cb(new Error('Only image files are allowed'));
  },
});

const updateProfileValidation = [
  body('name').optional().trim().isLength({ min: 2, max: 100 }).withMessage('Name must be 2-100 characters'),
  body('gender').optional().isIn(['male', 'female', 'other', 'prefer_not']).withMessage('Invalid gender'),
];

const reportValidation = [
  body('targetUuid').notEmpty().withMessage('Target user required'),
  body('reason').isIn(['inappropriate', 'harassment', 'spam', 'nudity', 'underage', 'other']).withMessage('Invalid reason'),
];

router.get('/profile', authenticate, getProfile);
router.put('/profile', authenticate, updateProfileValidation, updateProfile);
router.put('/change-password', authenticate, changePassword);
router.post('/avatar', authenticate, upload.single('avatar'), uploadAvatar);
router.post('/block', authenticate, blockUser);
router.post('/report', authenticate, reportValidation, reportUser);
router.get('/sessions', authenticate, getSessionHistory);

module.exports = router;
