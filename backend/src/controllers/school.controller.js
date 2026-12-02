const prisma = require('../utils/prisma');
const { successResponse, errorResponse, paginatedResponse, getPagination, buildPaginationMeta } = require('../utils/response');

async function listSchools(req, res, next) {
  try {
    const { page = 1, limit = 20, search } = req.query;
    const { skip, ...pagination } = getPagination(page, limit);
    const where = { deletedAt: null };
    if (search) {
      where.OR = [
        { name: { contains: search } },
        { slug: { contains: search } }
      ];
    }
    const [schools, total] = await Promise.all([
      prisma.school.findMany({ where, skip, take: pagination.limit, orderBy: { name: 'asc' } }),
      prisma.school.count({ where })
    ]);
    return paginatedResponse(res, schools, buildPaginationMeta(total, pagination.page, pagination.limit));
  } catch (error) { next(error); }
}

async function getSchool(req, res, next) {
  try {
    // Use raw SQL to include `description` — Prisma client was compiled before
    // the 20260822_add_school_description migration, so prisma.school.findUnique
    // doesn't return the field yet. Raw SQL works on all column versions.
    const rows = await prisma.$queryRawUnsafe(
      `SELECT s.id, s.name, s.slug, s.type, s.description,
              s.address, s.city, s.state, s.country, s.phone, s.email,
              s.website, s.logoUrl, s.timezone, s.isActive,
              s.deletedAt, s.createdAt, s.updatedAt
       FROM schools s
       WHERE s.id = ? AND s.deletedAt IS NULL
       LIMIT 1`,
      req.params.id
    );
    if (!rows || rows.length === 0) return errorResponse(res, 'School not found', 404);
    const school = rows[0];

    // SEC-001: full record (settings, contact, internal flags) is reserved for
    // active members of THIS school — resolved by resolveSchoolRecordAccess in
    // school.routes.js. Everyone else (public browse / join-school flow) gets a
    // public projection that matches GET /search plus description and website.
    if (!req.schoolFullRecord) {
      return successResponse(res, {
        id:          school.id,
        name:        school.name,
        slug:        school.slug,
        type:        school.type,
        description: school.description,
        city:        school.city,
        state:       school.state,
        country:     school.country,
        website:     school.website,
        logoUrl:     school.logoUrl,
      });
    }

    // Load settings via ORM (settings table has no new columns)
    const settings = await prisma.schoolSettings.findUnique({
      where: { schoolId: req.params.id }
    }).catch(() => null);

    return successResponse(res, { ...school, settings: settings || null });
  } catch (error) { next(error); }
}

async function createSchool(req, res, next) {
  try {
    // Explicit field extraction prevents mass assignment
    const {
      name, slug, type, description, address, city, state, country,
      phone, email, website, logoUrl, timezone
    } = req.body;

    const school = await prisma.school.create({
      data: {
        name,
        slug,
        type:        type        || 'school',
        description: description || null,
        address:     address     || null,
        city:        city        || null,
        state:       state       || null,
        country:     country     || 'US',
        phone:       phone       || null,
        email:       email       || null,
        website:     website     || null,
        logoUrl:     logoUrl     || null,
        timezone:    timezone    || 'America/New_York',
        settings: { create: {} }
      },
      include: { settings: true }
    });
    return successResponse(res, school, 'School created', 201);
  } catch (error) { next(error); }
}

async function updateSchool(req, res, next) {
  try {
    // Explicit field extraction prevents mass assignment
    // Sensitive fields (deletedAt, isActive) are NOT accepted from req.body
    const {
      name, slug, type, description, address, city, state, country,
      phone, email, website, logoUrl, timezone
    } = req.body;

    // Build safe ORM update data (known-safe fields, no description yet — see below)
    const data = {};
    if (name     !== undefined) data.name     = name;
    if (slug     !== undefined) data.slug     = slug;
    if (type     !== undefined) data.type     = type;
    if (address  !== undefined) data.address  = address  || null;
    if (city     !== undefined) data.city     = city     || null;
    if (state    !== undefined) data.state    = state    || null;
    if (country  !== undefined) data.country  = country;
    if (phone    !== undefined) data.phone    = phone    || null;
    if (email    !== undefined) data.email    = email    || null;
    if (website  !== undefined) data.website  = website  || null;
    if (logoUrl  !== undefined) data.logoUrl  = logoUrl  || null;
    if (timezone !== undefined) data.timezone = timezone;

    // Update ORM-known fields
    if (Object.keys(data).length > 0) {
      await prisma.school.update({ where: { id: req.params.id }, data });
    }

    // description: Prisma client was compiled before this column was added.
    // Use raw SQL to avoid P2022 "Unknown argument" error until prisma generate is run.
    if (description !== undefined) {
      await prisma.$executeRawUnsafe(
        'UPDATE schools SET description = ?, updatedAt = NOW() WHERE id = ?',
        description || null,
        req.params.id
      );
    }

    // Re-fetch full row including description
    const rows = await prisma.$queryRawUnsafe(
      'SELECT id, name, slug, type, description, address, city, state, country, phone, email, website, logoUrl, timezone, isActive, createdAt, updatedAt FROM schools WHERE id = ? LIMIT 1',
      req.params.id
    );
    return successResponse(res, rows[0] || null, 'School updated');
  } catch (error) { next(error); }
}

async function updateSchoolSettings(req, res, next) {
  try {
    // Explicit field extraction prevents mass assignment on settings
    const {
      gradingScale, attendanceTypes, behaviorCategories, workingDays,
      schoolStartTime, schoolEndTime, allowSelfCheckIn, requireGpsCheckIn,
      parentNotifications, smsEnabled, emailEnabled, pushEnabled,
      maxAbsenceAlert, passingGrade
    } = req.body;

    const data = {};
    if (gradingScale         !== undefined) data.gradingScale         = gradingScale         || null;
    if (attendanceTypes      !== undefined) data.attendanceTypes      = attendanceTypes      || null;
    if (behaviorCategories   !== undefined) data.behaviorCategories   = behaviorCategories   || null;
    if (workingDays          !== undefined) data.workingDays          = workingDays          || null;
    if (schoolStartTime      !== undefined) data.schoolStartTime      = schoolStartTime;
    if (schoolEndTime        !== undefined) data.schoolEndTime        = schoolEndTime;
    if (allowSelfCheckIn     !== undefined) data.allowSelfCheckIn     = Boolean(allowSelfCheckIn);
    if (requireGpsCheckIn    !== undefined) data.requireGpsCheckIn    = Boolean(requireGpsCheckIn);
    if (parentNotifications  !== undefined) data.parentNotifications  = Boolean(parentNotifications);
    if (smsEnabled           !== undefined) data.smsEnabled           = Boolean(smsEnabled);
    if (emailEnabled         !== undefined) data.emailEnabled         = Boolean(emailEnabled);
    if (pushEnabled          !== undefined) data.pushEnabled          = Boolean(pushEnabled);
    if (maxAbsenceAlert      !== undefined) data.maxAbsenceAlert      = parseInt(maxAbsenceAlert);
    if (passingGrade         !== undefined) data.passingGrade         = parseFloat(passingGrade);

    const settings = await prisma.schoolSettings.upsert({
      where:  { schoolId: req.params.id },
      update: data,
      create: { schoolId: req.params.id, ...data }
    });
    return successResponse(res, settings, 'Settings updated');
  } catch (error) { next(error); }
}

async function deleteSchool(req, res, next) {
  try {
    await prisma.school.update({
      where: { id: req.params.id },
      data: { deletedAt: new Date() }
    });
    return successResponse(res, null, 'School deleted');
  } catch (error) { next(error); }
}

async function getSchoolStats(req, res, next) {
  try {
    const { id } = req.params;
    const [students, teachers, classes, guardians] = await Promise.all([
      prisma.student.count({ where: { schoolId: id, deletedAt: null } }),
      prisma.teacher.count({ where: { schoolId: id, deletedAt: null } }),
      prisma.class.count({ where: { schoolId: id, isActive: true, deletedAt: null } }),
      prisma.guardian.count({ where: { schoolId: id, deletedAt: null } })
    ]);
    return successResponse(res, { students, teachers, classes, guardians });
  } catch (error) { next(error); }
}

module.exports = { listSchools, getSchool, createSchool, updateSchool, updateSchoolSettings, deleteSchool, getSchoolStats };
