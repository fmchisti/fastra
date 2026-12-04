import type { IncomingMessage } from "node:http";
import { isIP } from "node:net";

const FORWARDED_FOR = "x-forwarded-for";

/**
 * Makes `request.ip` the address a hosting platform's proxy sends in its own header (REAL_IP_HEADER).
 *
 * The result goes to Fastify's `rewriteUrl` option, together with `trustProxy: true`. It does not
 * change the URL: `rewriteUrl` is the one place that gets the request before Fastify reads the
 * client address for logs, rate limits, and hooks. It puts the header's value in `x-forwarded-for`
 * in place of whatever the client sent. A request without a valid address in the header did not
 * come through the proxy: its `x-forwarded-for` is removed, so `request.ip` is the connection's address.
 */
export const realIpFromHeader =
  (header: string) =>
  (request: IncomingMessage): string => {
    const value = request.headers[header];
    const address = typeof value === "string" ? value.trim() : "";
    if (isIP(address) !== 0) {
      request.headers[FORWARDED_FOR] = address;
    } else {
      delete request.headers[FORWARDED_FOR];
    }
    return request.url ?? "/";
  };
