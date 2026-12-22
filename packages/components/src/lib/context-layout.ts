// The arithmetic behind the pictures of a context window.

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

const sum = (values: ReadonlyArray<number>) => values.reduce((total, value) => total + value, 0);

/** The longest side over the shortest, at its worst in a row laid along `side`. */
const worst = (row: ReadonlyArray<number>, side: number) => {
  const total = sum(row);
  return Math.max(
    ...row.map((area) =>
      Math.max((side * side * area) / total ** 2, total ** 2 / (side * side * area)),
    ),
  );
};

/**
 * A squarified treemap: a rectangle for each weight, in the order given, as near to square as
 * they go. Largest first gives the best shapes. A weight of nothing gets an empty one.
 */
export const squarify = (weights: ReadonlyArray<number>, within: Rect): ReadonlyArray<Rect> => {
  const total = sum(weights.map((weight) => Math.max(0, weight)));
  const empty: Rect = { x: within.x, y: within.y, width: 0, height: 0 };
  const rects = weights.map(() => empty);
  if (total <= 0 || within.width <= 0 || within.height <= 0) {
    return rects;
  }
  const scale = (within.width * within.height) / total;
  const waiting = weights.flatMap((weight, index) =>
    weight > 0 ? [{ index, area: weight * scale }] : [],
  );
  let { x, y, width, height } = within;
  while (waiting.length > 0) {
    const side = Math.min(width, height);
    let count = 1;
    const areas = waiting.map(({ area }) => area);
    while (
      count < areas.length &&
      worst(areas.slice(0, count + 1), side) <= worst(areas.slice(0, count), side)
    ) {
      count += 1;
    }
    const row = waiting.splice(0, count);
    const thickness = sum(row.map(({ area }) => area)) / side;
    let along = 0;
    for (const { index, area } of row) {
      const length = area / thickness;
      rects[index] =
        width >= height
          ? { x, y: y + along, width: thickness, height: length }
          : { x: x + along, y, width: length, height: thickness };
      along += length;
    }
    if (width >= height) {
      x += thickness;
      width -= thickness;
    } else {
      y += thickness;
      height -= thickness;
    }
  }
  return rects;
};

/**
 * Shares `cells` out by weight, so they add up to it. What has any weight has at least one, for
 * as long as there are enough to go round.
 */
export const allocate = (weights: ReadonlyArray<number>, cells: number): ReadonlyArray<number> => {
  const total = sum(weights);
  if (total <= 0 || cells <= 0) {
    return weights.map(() => 0);
  }
  const exact = weights.map((weight) => (weight / total) * cells);
  const shares = exact.map((value) => (value > 0 ? Math.max(1, Math.floor(value)) : 0));
  let left = cells - sum(shares);
  while (left !== 0) {
    const step = Math.sign(left);
    // The one furthest from its due, on the side that is being corrected.
    let pick = -1;
    let most = Number.NEGATIVE_INFINITY;
    for (const [index, share] of shares.entries()) {
      const off = ((exact[index] ?? 0) - share) * step;
      if ((exact[index] ?? 0) > 0 && (step > 0 || share > 0) && off > most) {
        most = off;
        pick = index;
      }
    }
    shares[pick] = (shares[pick] ?? 0) + step;
    left -= step;
  }
  return shares;
};
