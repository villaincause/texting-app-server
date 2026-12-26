// marks database error
export function markDatabaseError(response, error) {
  // only tag errors from the database driver or connection pool
  if (
    !response.headersSent &&
    (/^(ORA|NJS|DPI)-\d+$/.test(error?.code ?? "") ||
      Number.isInteger(error?.errorNum))
  ) {
    response.setHeader("X-Database-Error", "1");
  }
}
