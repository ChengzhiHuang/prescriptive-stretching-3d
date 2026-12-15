// Optional second sweep between the regular 1% checkpoints, including
// intermediate rib expansion. The release gate always runs the original
// 100-interval sweep separately to retain its jump and swept-area checks.
export const contourGrid =
  process.env.CONTOUR_STRESS === '1' ? { steps: 200, breaths: [0, 0.5, 1] } : { steps: 100, breaths: [0, 1] };

// Additional half-percent cage and atlas sweeps use the exact same paths.
export const jointGrid = [13, 18, 19, 27, 29, 40];
