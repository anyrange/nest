// Colors that tell things apart, in an order that keeps neighbors distinct for color-blind eyes.

/** How many there are: past them a thing is gray, as a color used twice would name two. */
export const SERIES = 6;

/** The color of the thing at `index`, for a `style`. */
export const seriesColor = (index: number): string =>
  index >= 0 && index < SERIES ? `var(--series-${index + 1})` : "var(--muted-foreground)";
