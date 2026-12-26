/** Egress writer (#90): the egress database's writes, answered from a worker thread (see egress-writer.worker.ts). */
import { EgressLog } from "./egress.ts";
import { serveWorker } from "./worker-bus.ts";

/** Handles "open" (the database dir; sent first by WorkerBus init) and "recordMany". */
export function serveEgressWriter(port: Parameters<typeof serveWorker>[0]): void {
  let log: EgressLog | null = null;
  serveWorker(port, {
    open: (dir: string) => void (log = new EgressLog(dir)),
    recordMany: (entries: Parameters<EgressLog["recordMany"]>[0]) => {
      if (!log) throw new Error("egress writer not opened");
      return log.recordMany(entries);
    },
  });
}
