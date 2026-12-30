declare const LUMIO_VERSION: string;
declare const LUMIO_RUNTIME_VERSION: string;
export const version = typeof LUMIO_RUNTIME_VERSION === "string" ? LUMIO_RUNTIME_VERSION
  : typeof LUMIO_VERSION === "string" ? LUMIO_VERSION : "0.0.0-dev";
