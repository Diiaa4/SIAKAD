class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

class ShardUnavailableError extends HttpError {
  constructor(shard, cause) {
    super(503, `${shard.name} tidak tersedia (${(cause && cause.message) || cause})`, {
      shard: shard.name,
    });
  }
}

module.exports = { HttpError, ShardUnavailableError };
