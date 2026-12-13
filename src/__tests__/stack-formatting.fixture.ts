/**
 * Whether the engine formats a stack when `Error.captureStackTrace` captures
 * it, as JavaScriptCore does. V8 formats on the first read of `stack`, so a
 * test of that deferral holds on V8 only.
 */
export const formatsStackOnCapture: boolean = (() => {
  const capture = (Error as { captureStackTrace?: (target: object) => void })
    .captureStackTrace;
  if (typeof capture !== "function") return false;
  const original = Error.prepareStackTrace;
  let formats = 0;
  Error.prepareStackTrace = () => {
    formats += 1;
    return "";
  };
  try {
    capture({});
  } finally {
    Error.prepareStackTrace = original;
  }
  return formats > 0;
})();
