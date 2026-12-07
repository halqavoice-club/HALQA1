'use strict';
/**
 * Grading scale utilities — POLICY 01 (per-school configurable grading scale).
 *
 * Historical grades are stored with their letterGrade at the time of creation.
 * Changing SchoolSettings.gradingScale does NOT recalculate stored grades —
 * only NEW grades use the current scale (POLICY 01, point 7).
 */

const prisma = require('./prisma');
const logger = require('./logger');

/** Default A+–F scale (13 bands). Used when no school scale is configured. */
const DEFAULT_SCALE = Object.freeze([
  { min: 97, letter: 'A+' }, { min: 93, letter: 'A' }, { min: 90, letter: 'A-' },
  { min: 87, letter: 'B+' }, { min: 83, letter: 'B' }, { min: 80, letter: 'B-' },
  { min: 77, letter: 'C+' }, { min: 73, letter: 'C' }, { min: 70, letter: 'C-' },
  { min: 67, letter: 'D+' }, { min: 63, letter: 'D' }, { min: 60, letter: 'D-' },
  { min: 0,  letter: 'F'  },
]);

/**
 * Validate that a gradingScale JSON value is a usable array of { min, letter }.
 * Returns the validated scale or null if invalid.
 */
function validateScale(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  for (const entry of raw) {
    if (
      typeof entry !== 'object' ||
      entry === null ||
      typeof entry.min !== 'number' ||
      typeof entry.letter !== 'string' ||
      entry.letter.trim() === ''
    ) {
      return null;
    }
  }
  // Sort descending by min so find() returns the first matching band.
  return [...raw].sort((a, b) => b.min - a.min);
}

/**
 * Load the grading scale for a school.
 * Returns the school's configured scale if valid, otherwise the default scale.
 * Never throws — invalid configuration falls back gracefully.
 */
async function getSchoolGradingScale(schoolId) {
  if (!schoolId) return DEFAULT_SCALE;
  try {
    const settings = await prisma.schoolSettings.findUnique({
      where: { schoolId },
      select: { gradingScale: true },
    });
    if (!settings || settings.gradingScale === null || settings.gradingScale === undefined) {
      return DEFAULT_SCALE;
    }
    const validated = validateScale(settings.gradingScale);
    if (!validated) {
      logger.warn(`[gradingScale] Invalid gradingScale for school ${schoolId}; using default`);
      return DEFAULT_SCALE;
    }
    return validated;
  } catch (err) {
    logger.warn(`[gradingScale] Failed to load scale for school ${schoolId}: ${err.message}; using default`);
    return DEFAULT_SCALE;
  }
}

/**
 * Map a percentage to a letter grade using the provided scale.
 * Falls back to 'F' if percentage is null/undefined/NaN.
 */
function calculateLetterGrade(percentage, scale) {
  if (percentage === null || percentage === undefined || isNaN(percentage)) return 'F';
  const s = scale || DEFAULT_SCALE;
  const entry = s.find(e => percentage >= e.min);
  return entry ? entry.letter : 'F';
}

/**
 * Compute a GPA value from a letter grade using the standard 4.0 mapping.
 */
function calculateGpa(letterGrade) {
  const map = {
    'A+': 4.0, 'A': 4.0, 'A-': 3.7,
    'B+': 3.3, 'B': 3.0, 'B-': 2.7,
    'C+': 2.3, 'C': 2.0, 'C-': 1.7,
    'D+': 1.3, 'D': 1.0, 'D-': 0.7,
    'F':  0.0,
  };
  return map[letterGrade] ?? 0.0;
}

/**
 * Weighted grade calculation — POLICY 07.
 *
 * Algorithm:
 *   For each grade: P_i = (score_i / maxScore_i) * 100
 *   Within category j: C_j = Σ(P_i × W_i) / Σ(W_i)   [W_i = Grade.weight]
 *   Final: F = Σ(C_j × CW_j) / Σ(CW_j)               [CW_j = GradeCategory.weight]
 *
 * Fallback: if no categories, all weights are absent, or all weights equal 1.0
 * (the ORM default), returns a simple arithmetic mean of all percentages.
 *
 * @param {Array<{ score: number, maxScore: number, weight?: number, categoryId?: string }>} grades
 * @param {Array<{ id: string, weight?: number }>} categories
 * @returns {number} final percentage (0–100)
 */
function calculateWeightedGrade(grades, categories) {
  if (!grades || grades.length === 0) return 0;

  // Check if any real weighting is present
  const allDefaultWeight = grades.every(g => !g.weight || g.weight === 1.0);
  const hasCategories = categories && categories.length > 0;
  const allCatDefaultWeight = !hasCategories || categories.every(c => !c.weight || c.weight === 1.0);

  if (allDefaultWeight && allCatDefaultWeight) {
    // Simple arithmetic mean fallback
    const sum = grades.reduce((acc, g) => acc + (g.score / (g.maxScore || 100)) * 100, 0);
    return sum / grades.length;
  }

  if (!hasCategories) {
    // No categories — weighted mean within single implicit group
    let weightedSum = 0;
    let totalWeight = 0;
    for (const g of grades) {
      const p = (g.score / (g.maxScore || 100)) * 100;
      const w = g.weight || 1.0;
      weightedSum += p * w;
      totalWeight += w;
    }
    return totalWeight > 0 ? weightedSum / totalWeight : 0;
  }

  // Build a map: categoryId -> category
  const catMap = {};
  for (const c of categories) catMap[c.id] = c;

  // Group grades by category
  const byCategory = {};
  const uncategorized = [];
  for (const g of grades) {
    if (g.categoryId && catMap[g.categoryId]) {
      if (!byCategory[g.categoryId]) byCategory[g.categoryId] = [];
      byCategory[g.categoryId].push(g);
    } else {
      uncategorized.push(g);
    }
  }

  // Calculate per-category score
  const catScores = [];
  for (const [catId, catGrades] of Object.entries(byCategory)) {
    let wSum = 0, wTotal = 0;
    for (const g of catGrades) {
      const p = (g.score / (g.maxScore || 100)) * 100;
      const w = g.weight || 1.0;
      wSum += p * w;
      wTotal += w;
    }
    const catScore = wTotal > 0 ? wSum / wTotal : 0;
    const catWeight = catMap[catId]?.weight || 1.0;
    catScores.push({ score: catScore, weight: catWeight });
  }

  // Handle uncategorized grades as an implicit extra group with weight 1
  if (uncategorized.length > 0) {
    let wSum = 0, wTotal = 0;
    for (const g of uncategorized) {
      const p = (g.score / (g.maxScore || 100)) * 100;
      const w = g.weight || 1.0;
      wSum += p * w;
      wTotal += w;
    }
    catScores.push({ score: wTotal > 0 ? wSum / wTotal : 0, weight: 1.0 });
  }

  if (catScores.length === 0) return 0;

  // Final: weighted mean across categories
  let finalSum = 0, finalTotal = 0;
  for (const { score, weight } of catScores) {
    finalSum += score * weight;
    finalTotal += weight;
  }
  return finalTotal > 0 ? finalSum / finalTotal : 0;
}

module.exports = {
  DEFAULT_SCALE,
  validateScale,
  getSchoolGradingScale,
  calculateLetterGrade,
  calculateGpa,
  calculateWeightedGrade,
};
