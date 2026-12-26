// Worker entry (#90): the egress database is written here, off the UI thread. Logic lives in egress-writer.ts.
import { serveEgressWriter } from "./egress-writer.ts";

declare const self: Parameters<typeof serveEgressWriter>[0];
serveEgressWriter(self);
