const router = require('express').Router();
const { authenticate } = require('../middleware/auth.middleware');
const { eduMember } = require('../middleware/educationAuth');
const ctrl = require('../controllers/student-report.controller');

router.use(authenticate);

/**
 * @swagger
 * tags:
 *   name: Student Reports
 *   description: Student attendance report endpoints
 */

// GET /api/reports/student/:studentId
// Summary: attendance %, totals, streak
router.get('/student/:studentId', ...eduMember, ctrl.getStudentSummary);

// GET /api/reports/student/:studentId/history
// Daily history list with pagination
// Query: startDate, endDate, classId, status, page, limit
router.get('/student/:studentId/history', ...eduMember, ctrl.getStudentHistory);

// GET /api/reports/student/:studentId/calendar?month=YYYY-MM
// Monthly calendar grid with color-coded days
router.get('/student/:studentId/calendar', ...eduMember, ctrl.getStudentCalendar);

// GET /api/reports/student/:studentId/export/csv
router.get('/student/:studentId/export/csv', ...eduMember, ctrl.exportCSV);

// GET /api/reports/student/:studentId/export/excel
router.get('/student/:studentId/export/excel', ...eduMember, ctrl.exportExcel);

// GET /api/reports/student/:studentId/export/pdf
router.get('/student/:studentId/export/pdf', ...eduMember, ctrl.exportPDF);

// GET /api/v1/student-reports/student/:studentId/grades/export/pdf
router.get('/student/:studentId/grades/export/pdf', ...eduMember, ctrl.exportGradesPDF);

// GET /api/reports/student/:studentId/trend
// Weekly + monthly attendance trend using raw MySQL queries
router.get('/student/:studentId/trend', ...eduMember, ctrl.getStudentTrend);

module.exports = router;