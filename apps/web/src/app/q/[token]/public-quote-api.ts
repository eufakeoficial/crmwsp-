import { publicQuoteSchema } from "@crmwsp/contracts";
import { request } from "../../../lib/api";

/** The token is a path segment: always encode it so a crafted link cannot leave this prefix. */
const quotePath = (token: string): string => `/public/quotes/${encodeURIComponent(token)}`;

/** Public acceptance endpoints of the API (ADR 0010), reached through the same-origin `/api` rewrite. */
export const publicQuoteApi = {
  view: (token: string) => request(quotePath(token), { schema: publicQuoteSchema }),
  accept: (token: string) => request(`${quotePath(token)}/accept`, { method: "POST", schema: publicQuoteSchema }),
};
