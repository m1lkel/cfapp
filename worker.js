// CFApp Telegram Mini App Worker draft.
// Expected Cloudflare bindings: D1 database "DB" and secret "TELEGRAM_BOT_TOKEN".
// Telegram bot username: @CFApp_official_bot

const ALLOWED_ORIGIN = "https://m1lkel.github.io";
const BOT_USERNAME = "CFApp_official_bot";
const CHANNEL_USERNAME = "@cfapp_official";
const SUBSCRIPTION_TASK_ID = 1;
const SUBSCRIPTION_REWARD = 25;
const MAX_INIT_DATA_AGE_SECONDS = 3600;
const MAX_FUTURE_SKEW_SECONDS = 30;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin");
    const corsHeaders = getCorsHeaders(origin);

    if (request.method === "OPTIONS") {
      if (origin && origin !== ALLOWED_ORIGIN) {
        return jsonError(
          403,
          "ORIGIN_NOT_ALLOWED",
          "This origin is not allowed.",
          corsHeaders,
        );
      }

      return new Response(null, { status: 204, headers: corsHeaders });
    }

    if (origin && origin !== ALLOWED_ORIGIN) {
      return jsonError(
        403,
        "ORIGIN_NOT_ALLOWED",
        "This origin is not allowed.",
        corsHeaders,
      );
    }

    try {
      if (url.pathname === "/health") {
        if (request.method !== "GET") {
          return methodNotAllowed("GET, OPTIONS", corsHeaders);
        }
        return jsonResponse({ ok: true, status: "healthy" }, 200, corsHeaders);
      }

      if (url.pathname === "/health/bot") {
        if (request.method !== "GET") {
          return methodNotAllowed("GET, OPTIONS", corsHeaders);
        }
        const token = requireBotToken(env);
        const telegramResponse = await fetch(
          `https://api.telegram.org/bot${token}/getMe`,
        );
        const telegramResult = await telegramResponse.json();
        if (!telegramResponse.ok || !telegramResult.ok) {
          return jsonError(
            502,
            "BOT_TOKEN_REJECTED",
            "Telegram did not accept the configured bot token.",
            corsHeaders,
          );
        }
        return jsonResponse(
          {
            ok: true,
            botUsername: telegramResult.result?.username ?? null,
            expectedBotUsername: BOT_USERNAME,
            matchesExpectedBot: telegramResult.result?.username === BOT_USERNAME,
          },
          200,
          corsHeaders,
        );
      }

      if (url.pathname === "/api/me") {
        if (request.method !== "GET") {
          return methodNotAllowed("GET, OPTIONS", corsHeaders);
        }
        const { user } = await authenticate(request, env);
        const db = requireDatabase(env);
        const profile = await getOrCreateUser(db, user);
        return jsonResponse({ ok: true, user: profile }, 200, corsHeaders);
      }

      if (url.pathname === "/api/tasks") {
        if (request.method !== "GET") {
          return methodNotAllowed("GET, OPTIONS", corsHeaders);
        }
        const { user } = await authenticate(request, env);
        const db = requireDatabase(env);
        const profile = await getOrCreateUser(db, user);
        const result = await db
          .prepare(
            `SELECT
               tasks.id,
               tasks.title,
               tasks.description,
               tasks.target_channel,
               tasks.reward,
               CASE WHEN task_completions.user_id IS NULL THEN 0 ELSE 1 END AS completed
             FROM tasks
             LEFT JOIN task_completions
               ON task_completions.task_id = tasks.id
               AND task_completions.user_id = ?
             WHERE tasks.active = 1
             ORDER BY tasks.id`,
          )
          .bind(profile.id)
          .all();

        return jsonResponse(
          {
            ok: true,
            tasks: result.results.map((task) => ({
              ...task,
              completed: Boolean(task.completed),
            })),
          },
          200,
          corsHeaders,
        );
      }

      if (url.pathname === "/api/tasks/verify-subscription") {
        if (request.method !== "POST") {
          return methodNotAllowed("POST, OPTIONS", corsHeaders);
        }
        const { user } = await authenticate(request, env);
        const db = requireDatabase(env);
        const token = requireBotToken(env);
        const task = await db
          .prepare(
            `SELECT id, target_channel, reward
             FROM tasks
             WHERE id = ? AND active = 1`,
          )
          .bind(SUBSCRIPTION_TASK_ID)
          .first();

        if (!task) {
          throw new HttpError(
            404,
            "SUBSCRIPTION_TASK_NOT_FOUND",
            "The subscription task is not configured.",
          );
        }
        if (task.target_channel !== CHANNEL_USERNAME) {
          throw new HttpError(
            500,
            "SUBSCRIPTION_TASK_MISCONFIGURED",
            "The subscription task channel does not match the configured channel.",
          );
        }
        if (task.reward !== SUBSCRIPTION_REWARD) {
          throw new HttpError(
            500,
            "SUBSCRIPTION_TASK_MISCONFIGURED",
            "The subscription task reward does not match the configured reward.",
          );
        }

        const membership = await telegramGetChatMember(
          user.id,
          CHANNEL_USERNAME,
          token,
        );
        const isSubscribed =
          ["creator", "administrator", "member"].includes(membership.status) ||
          (membership.status === "restricted" && membership.is_member === true);

        if (!isSubscribed) {
          throw new HttpError(
            403,
            "CHANNEL_SUBSCRIPTION_REQUIRED",
            `Subscribe to ${CHANNEL_USERNAME} before verifying this task.`,
          );
        }

        const profile = await getOrCreateUser(db, user);
        const completion = await db
          .prepare(
            `INSERT OR IGNORE INTO task_completions
               (task_id, user_id, created_at)
             VALUES (?, ?, ?)`,
          )
          .bind(
            SUBSCRIPTION_TASK_ID,
            profile.id,
            new Date().toISOString(),
          )
          .run();

        // A schema trigger creates one idempotent ledger row and credits the
        // wallet in the same SQLite transaction as the completion insert.
        const awarded = completion.meta?.changes === 1;
        const updatedProfile = await db
          .prepare(
            `SELECT id, telegram_id, username, first_name, coins
             FROM users
             WHERE id = ?`,
          )
          .bind(profile.id)
          .first();

        return jsonResponse(
          {
            ok: true,
            taskId: SUBSCRIPTION_TASK_ID,
            subscribed: true,
            awarded,
            reward: awarded ? SUBSCRIPTION_REWARD : 0,
            user: updatedProfile,
          },
          200,
          corsHeaders,
        );
      }

      throw new HttpError(404, "ROUTE_NOT_FOUND", "The requested route was not found.");
    } catch (error) {
      if (error instanceof HttpError) {
        console.warn("CFAPP_REQUEST_REJECTED", {
          code: error.code,
          status: error.status,
          message: error.message,
        });
        return jsonError(
          error.status,
          error.code,
          error.message,
          corsHeaders,
        );
      }

      return jsonError(
        500,
        "INTERNAL_ERROR",
        "The request could not be completed.",
        corsHeaders,
      );
    }
  },
};

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
  }
}

function getCorsHeaders(origin) {
  const headers = new Headers({ Vary: "Origin" });
  if (origin === ALLOWED_ORIGIN) {
    headers.set("Access-Control-Allow-Origin", ALLOWED_ORIGIN);
    headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    headers.set(
      "Access-Control-Allow-Headers",
      "Content-Type, X-Telegram-Init-Data",
    );
    headers.set("Access-Control-Max-Age", "86400");
  }
  return headers;
}

function jsonResponse(data, status, headers) {
  const responseHeaders = new Headers(headers);
  responseHeaders.set("Content-Type", "application/json; charset=utf-8");
  responseHeaders.set("Cache-Control", "no-store");
  return new Response(JSON.stringify(data), { status, headers: responseHeaders });
}

function jsonError(status, code, message, headers) {
  return jsonResponse(
    { ok: false, error: { code, message } },
    status,
    headers,
  );
}

function methodNotAllowed(allowedMethods, headers) {
  const response = jsonError(
    405,
    "METHOD_NOT_ALLOWED",
    "This HTTP method is not allowed for the requested route.",
    headers,
  );
  response.headers.set("Allow", allowedMethods);
  return response;
}

function requireDatabase(env) {
  if (!env.DB || typeof env.DB.prepare !== "function") {
    throw new HttpError(
      503,
      "D1_BINDING_MISSING",
      "The D1 database binding DB is not configured.",
    );
  }
  return env.DB;
}

function requireBotToken(env) {
  if (!env.TELEGRAM_BOT_TOKEN) {
    throw new HttpError(
      503,
      "BOT_TOKEN_MISSING",
      "The TELEGRAM_BOT_TOKEN secret is not configured.",
    );
  }
  return env.TELEGRAM_BOT_TOKEN;
}

async function authenticate(request, env) {
  const token = requireBotToken(env);
  const initData = request.headers.get("X-Telegram-Init-Data");
  if (!initData) {
    throw new HttpError(
      401,
      "INIT_DATA_REQUIRED",
      "Telegram Mini App initData is required.",
    );
  }

  const params = new URLSearchParams(initData);
  const hashes = params.getAll("hash");
  const authDateValues = params.getAll("auth_date");
  if (hashes.length !== 1 || authDateValues.length !== 1) {
    throw new HttpError(
      401,
      "INIT_DATA_INVALID",
      "Telegram initData must contain one hash and one auth_date.",
    );
  }

  const suppliedHash = hashes[0];
  const authDate = Number(authDateValues[0]);
  const now = Math.floor(Date.now() / 1000);
  if (!/^[a-f0-9]{64}$/i.test(suppliedHash)) {
    throw new HttpError(401, "INIT_DATA_INVALID", "Telegram initData hash is invalid.");
  }
  if (
    !Number.isSafeInteger(authDate) ||
    authDate <= 0 ||
    now - authDate > MAX_INIT_DATA_AGE_SECONDS ||
    authDate - now > MAX_FUTURE_SKEW_SECONDS
  ) {
    throw new HttpError(
      401,
      "INIT_DATA_EXPIRED",
      "Telegram initData is expired or has an invalid auth_date.",
    );
  }

  const checkString = [...params.entries()]
    .filter(([key]) => key !== "hash")
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");
  const encoder = new TextEncoder();

  // Telegram Web Apps: HMAC-SHA256(key="WebAppData", data=bot token),
  // then verify the sorted data-check string with that derived key.
  const derivationKey = await crypto.subtle.importKey(
    "raw",
    encoder.encode("WebAppData"),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const derivedSecret = await crypto.subtle.sign(
    "HMAC",
    derivationKey,
    encoder.encode(token),
  );
  const verificationKey = await crypto.subtle.importKey(
    "raw",
    derivedSecret,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const signature = hexToBytes(suppliedHash);
  const valid = await crypto.subtle.verify(
    "HMAC",
    verificationKey,
    signature,
    encoder.encode(checkString),
  );

  if (!valid) {
    throw new HttpError(
      401,
      "INIT_DATA_INVALID",
      "Telegram initData signature did not match.",
    );
  }

  const userValue = params.get("user");
  if (!userValue) {
    throw new HttpError(
      401,
      "INIT_DATA_INVALID",
      "Telegram initData does not include a user.",
    );
  }

  let user;
  try {
    user = JSON.parse(userValue);
  } catch {
    throw new HttpError(
      401,
      "INIT_DATA_INVALID",
      "Telegram initData user data is malformed.",
    );
  }
  if (!Number.isSafeInteger(user.id) || user.id <= 0) {
    throw new HttpError(
      401,
      "INIT_DATA_INVALID",
      "Telegram initData user ID is invalid.",
    );
  }

  return { user };
}

function hexToBytes(hex) {
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

async function getOrCreateUser(db, telegramUser) {
  await db
    .prepare(
      `INSERT INTO users (telegram_id, username, first_name)
       VALUES (?, ?, ?)
       ON CONFLICT(telegram_id) DO UPDATE SET
         username = excluded.username,
         first_name = excluded.first_name`,
    )
    .bind(
      telegramUser.id,
      telegramUser.username ?? null,
      telegramUser.first_name ?? "",
    )
    .run();

  const user = await db
    .prepare(
      `SELECT id, telegram_id, username, first_name, coins
       FROM users
       WHERE telegram_id = ?`,
    )
    .bind(telegramUser.id)
    .first();

  if (!user) {
    throw new HttpError(500, "USER_READ_FAILED", "The user profile could not be loaded.");
  }
  return user;
}

async function telegramGetChatMember(telegramUserId, channel, token) {
  let response;
  try {
    response = await fetch(
      `https://api.telegram.org/bot${token}/getChatMember`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: channel,
          user_id: telegramUserId,
        }),
      },
    );
  } catch {
    throw new HttpError(
      502,
      "TELEGRAM_UNAVAILABLE",
      "Telegram could not be reached to check channel membership.",
    );
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new HttpError(
      502,
      "TELEGRAM_BAD_RESPONSE",
      "Telegram returned an unreadable membership response.",
    );
  }
  if (!response.ok || !payload.ok || !payload.result) {
    throw new HttpError(
      502,
      "TELEGRAM_CHECK_FAILED",
      "Telegram could not verify channel membership. Check that the bot can access the channel.",
    );
  }
  return payload.result;
}