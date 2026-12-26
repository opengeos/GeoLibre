/**
 * Have `Math.random` give the same numbers in every run (mulberry32), to be put back in `afterEach`.
 * It is not a mock of `node:test`, which would take note of every call: too slow for a simulation.
 *
 * @returns A function that puts the real one back.
 */
export function seedRandom(): () => void {
  const { random } = Math;
  let seed = 7;
  Math.random = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let mixed = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
  return () => {
    Math.random = random;
  };
}
