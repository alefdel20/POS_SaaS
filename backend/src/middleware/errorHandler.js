module.exports = (err, req, res, next) => {
  const schemaError = ["42P01", "42703", "42704"].includes(String(err?.code || ""));
  const statusCode = schemaError ? 503 : (err.statusCode || 500);

  if (statusCode >= 500) {
    // Never err.detail: pg puts row values there (e.g. "Key (email)=(...) already exists").
    const path = String(req?.originalUrl || req?.url || "").split("?")[0];
    console.error(
      `[ERROR] ${req?.method || "-"} ${path || "-"} status=${statusCode} code=${err?.code || "-"} constraint=${err?.constraint || "-"} message=${err?.message}`,
      err?.stack || ""
    );
  }

  res.status(statusCode).json({
    message: schemaError ? "Feature schema is not ready" : (err.message || "Internal server error"),
    details: err.details || null
  });
};
