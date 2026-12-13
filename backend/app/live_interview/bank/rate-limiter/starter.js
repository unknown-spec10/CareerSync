class RateLimiter {
  // Rule: at most 5 requests per client in any 60-second sliding window.
  constructor() {
    // your data structures here
  }

  // allow(clientId, timestamp) -> true if the request is within limits
  allow(clientId, timestamp) {
    // your code here
    return true;
  }
}

module.exports = RateLimiter;
