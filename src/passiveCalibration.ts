import { existsSync } from "node:fs";
import { execFile } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { promisify } from "node:util";
import type { PtzPosition } from "./domain.js";

type Candidate = { host: string; id: string; number: number; pose: PtzPosition; activity: number };
type Observation = { status: string; epoch: string; estimate?: number; variance?: number };

async function measure(input: string): Promise<Observation> {
  const { stdout } = await promisify(execFile)(
    "python3",
    [path.join(import.meta.dirname, "../tools/visual/observe.py"), input],
    { timeout: 12000, maxBuffer: 16384 },
  );
  return JSON.parse(stdout);
}

export class PassiveCalibration {
  private db?: DatabaseSync;
  private running = false;
  private next = 0;
  private lastPreset = "";
  private key = "";
  private since = 0;
  constructor(
    private file: string,
    private url: string,
    private sample = measure,
  ) {}

  history() {
    const db = this.db ?? requireHistory(this.file);
    if (!db) return [];
    try {
      return db
        .prepare("SELECT * FROM observations ORDER BY time DESC LIMIT 100")
        .all()
        .map((row) => ({
          time: Number(row.time),
          preset: String(row.preset),
          ...(JSON.parse(String(row.details)) as Observation & { correction?: number }),
        }));
    } finally {
      if (!this.db) db.close();
    }
  }
  async poll(read: () => Promise<Candidate | null>, now = Date.now()) {
    if (this.running) return;
    this.running = true;
    try {
      const candidate = await read();
      const key = JSON.stringify(candidate);
      if (key !== this.key) {
        this.key = key;
        this.since = now;
      }
      if (
        !candidate ||
        now - this.since < 2000 ||
        (candidate.id === this.lastPreset && now < this.next)
      )
        return;
      this.lastPreset = candidate.id;
      this.next = now + 60000;
      if (!this.db) {
        const db = new DatabaseSync(this.file);
        db.exec(
          "CREATE TABLE IF NOT EXISTS observations(time INTEGER PRIMARY KEY, preset TEXT, status TEXT, details TEXT); CREATE INDEX IF NOT EXISTS recent ON observations(status,time)",
        );
        this.db = db;
      }
      const prior = this.db
        .prepare(
          "SELECT time, details FROM observations WHERE status='accepted' ORDER BY time DESC LIMIT 1",
        )
        .get();
      const result = await this.sample(
        JSON.stringify({
          ...candidate,
          url: this.url,
          time: now,
          prior: prior && { ...JSON.parse(String(prior.details)), time: prior.time },
        }),
      );
      if (JSON.stringify(await read()) !== key) return;
      this.db
        .prepare("INSERT INTO observations VALUES (?, ?, ?, ?)")
        .run(now, candidate.id, result.status, JSON.stringify({ ...result, pose: candidate.pose }));
      console.info("Visual calibration", candidate.id, result.status, result.estimate ?? "");
      this.db.prepare("DELETE FROM observations WHERE time < ?").run(now - 90 * 86400000);
    } finally {
      this.running = false;
    }
  }
}

function requireHistory(file: string) {
  if (!existsSync(file)) return;
  return new DatabaseSync(file, { readOnly: true });
}
