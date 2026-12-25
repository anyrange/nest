/**
 * A value of JSON that nobody can change, all through: what a store gives out is its own, shared by
 * all who read it. What is frozen already is left, as a new record keeps most of the last one.
 */
export const frozen = <A>(value: A): A => {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    Object.values(value).forEach(frozen);
  }
  return value;
};
