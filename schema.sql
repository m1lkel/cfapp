PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  telegram_id INTEGER NOT NULL UNIQUE,
  username TEXT,
  first_name TEXT NOT NULL DEFAULT '',
  coins INTEGER NOT NULL DEFAULT 0 CHECK (coins >= 0),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  target_channel TEXT NOT NULL,
  reward INTEGER NOT NULL CHECK (reward >= 0),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1))
);

CREATE TABLE IF NOT EXISTS task_completions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  UNIQUE(task_id, user_id)
);

CREATE TABLE IF NOT EXISTS transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  task_id INTEGER REFERENCES tasks(id),
  amount INTEGER NOT NULL,
  type TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(user_id, task_id, type)
);

CREATE INDEX IF NOT EXISTS idx_task_completions_user
  ON task_completions(user_id);

CREATE INDEX IF NOT EXISTS idx_transactions_user
  ON transactions(user_id, created_at);

INSERT OR IGNORE INTO tasks (id, title, description, target_channel, reward, active)
VALUES (1, 'Подписка на канал', 'Подпишись на @cfapp_official и подтверди подписку.', '@cfapp_official', 25, 1);

CREATE TRIGGER IF NOT EXISTS trg_task_completion_reward
AFTER INSERT ON task_completions
BEGIN
  INSERT OR IGNORE INTO transactions (user_id, task_id, amount, type, created_at)
  SELECT NEW.user_id, NEW.task_id, tasks.reward, 'task_reward', NEW.created_at
  FROM tasks
  WHERE tasks.id = NEW.task_id;

  UPDATE users
  SET coins = coins + (
    SELECT reward FROM tasks WHERE tasks.id = NEW.task_id
  )
  WHERE id = NEW.user_id;
END;
