/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** @param {unknown} error @param {string} code */
export function hasErrorCode(error, code) {
  return isRecord(error) && error.code === code;
}

/** @param {unknown} error */
export function errorMessage(error) {
  return error instanceof Error ? error.message : '未知错误';
}
