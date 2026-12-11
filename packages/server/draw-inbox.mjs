import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { RequestError } from './request.mjs';
import { drawTrace, logDrawTiming } from './draw-timing.mjs';

// Persist identity even after history retention deletes an image.
export function openDrawInbox(directory, draw, hasImage) {
  mkdirSync(directory, { recursive: true });
  const db = new DatabaseSync(join(directory, 'risu-draws.sqlite'));
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS draws (
      id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, payload TEXT, state TEXT NOT NULL, error TEXT
    );
    CREATE INDEX IF NOT EXISTS draws_state ON draws(state);`);
  db.exec("UPDATE draws SET state='queued' WHERE state='dispatching'");
  const first = db.prepare("SELECT * FROM draws WHERE state='queued' ORDER BY rowid LIMIT 1");
  const byId = db.prepare('SELECT state,error,fingerprint FROM draws WHERE id=?');
  const finish = db.prepare('UPDATE draws SET state=?, error=?, payload=NULL WHERE id=?');
  let running = false;
  async function drain() {
    if (running) return;
    running = true;
    try {
      // A crash after dispatch cannot prove the provider did not already charge.
      for (const { id } of db.prepare("SELECT id FROM draws WHERE state='running'").all()) {
        if (await hasImage(id)) finish.run('done', null, id);
        else finish.run('uncertain', '服务重启前已开始处理，结果无法确认，未重新绘制。', id);
      }
      for (let row; (row = first.get());) {
        db.prepare("UPDATE draws SET state='dispatching' WHERE id=?").run(row.id);
        try {
          const result = await draw(JSON.parse(row.payload), () => {
            db.prepare("UPDATE draws SET state='running' WHERE id=?").run(row.id);
          });
          if (result.history?.error) throw Error(result.history.error);
          finish.run('done', null, row.id);
        } catch (error) {
          if (error.status === 429 && error.fault === 'busy') {
            db.prepare("UPDATE draws SET state='queued' WHERE id=?").run(row.id);
            break;
          }
          finish.run('error', error.message, row.id);
        }
      }
    } catch (error) {
      console.error('无法更新绘图队列', error.code ?? error.name);
    } finally {
      running = false;
    }
  }
  const timer = setInterval(drain, 1500);
  timer.unref();
  return {
    close() { clearInterval(timer); db.close(); },
    enqueue(data) {
      const id = data.history.id;
      const payload = JSON.stringify(data);
      const fingerprint = createHash('sha256').update(payload).digest('hex');
      const old = byId.get(id);
      if (old && old.fingerprint !== fingerprint) throw new RequestError('图片 ID 已用于其他绘图内容。', 409);
      if (!old) {
        db.prepare("INSERT INTO draws VALUES (?,?,?,'queued',NULL)").run(id, fingerprint, payload);
        logDrawTiming(drawTrace(id), 'accepted');
      }
      return { id };
    },
    completed(ids) {
      return ids.flatMap(id => {
        const row = byId.get(id);
        if (!row) return [{ id, state: 'missing' }];
        return ['queued', 'dispatching', 'running'].includes(row.state) ? [] : [{ id, state: row.state, error: row.error }];
      });
    },
    waiting() { return db.prepare("SELECT COUNT(*) AS n FROM draws WHERE state='queued'").get().n; },
  };
}
