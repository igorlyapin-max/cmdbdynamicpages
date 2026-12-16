export const REPORT_CACHE_LIMITS = Object.freeze({
  maxSourceMiB: 256, maxEntries: 50000, maxEntryMiB: 16, maxDependencies: 10000, maxResultMiB: 64
});

export const CACHE_LIMIT_RANGES = Object.freeze({
  maxSourceMiB: [16, 4096], maxEntries: [100, 500000], maxEntryMiB: [1, 256],
  maxDependencies: [100, 100000], maxResultMiB: [1, 512]
});

export function validateCacheLimits(limits) {
  if (!limits || typeof limits !== 'object' || Array.isArray(limits)) {
    return [{ path: 'cacheLimits', message: 'An object is required.' }];
  }
  const errors = [];
  for (const key of Object.keys(limits)) {
    if (!Object.hasOwn(CACHE_LIMIT_RANGES, key)) errors.push({ path: 'cacheLimits', message: 'Unknown cache setting.' });
  }
  for (const [key, [min, max]] of Object.entries(CACHE_LIMIT_RANGES)) {
    const value = limits[key];
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      errors.push({ path: 'cacheLimits.' + key, message: `Expected an integer between ${min} and ${max}.` });
    }
  }
  if (!errors.length && limits.maxEntryMiB > limits.maxSourceMiB) {
    errors.push({ path: 'cacheLimits.maxEntryMiB', message: 'A single entry cannot exceed the source cache size.' });
  }
  return errors;
}
