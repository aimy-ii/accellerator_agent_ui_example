import React, { useState, useRef, useCallback, useEffect } from "react";
import { useStream } from "@langchain/langgraph-sdk/react";
import { Client } from "@langchain/langgraph-sdk";

// Фронт ходит на свой origin через Vite-прокси (/agent) — CORS не возникает.
// SDK строит запросы через `new URL(apiUrl + path)`, а это требует АБСОЛЮТНЫЙ
// URL — просто "/agent" браузер не принимает ("Invalid URL"). Поэтому берём
// origin страницы: путь всё равно "/agent/..." — тот же самый Vite-прокси.
const API_URL = `${window.location.origin}/agent`;
const ASSISTANT_ID = "customer_agent";

// Статусы треда (LangGraph): idle/busy/interrupted/error → человеческий вид.
const STATUS_LABELS = {
  idle: "готов",
  busy: "работает…",
  interrupted: "ждёт ответа",
  error: "ошибка",
};

// Название треда для списка. thread_id заказчику ничего не говорит — берём
// то, что реально узнаваемо: название проекта из state (`spec_title`
// появляется, как только агент завёл карточку), а до этого — по режиму.
function threadLabel(t) {
  const v = t.values || {};
  if (v.spec_title) return v.spec_title;
  if (v.mode === "edit") return "Правка проекта";
  if (v.mode === "create") return "Новый проект";
  return "Только начали разговор";
}

// "17 июл, 16:58" — без года (тред живёт недолго) и без relative-магии.
function formatWhen(iso) {
  try {
    return new Date(iso).toLocaleString("ru-RU", {
      day: "2-digit",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return iso;
  }
}

// ─── экран логина (JWT) ─────────────────────────────────────────────────────
function Gate({ onEnter }) {
  const [jwt, setJwt] = useState("");
  const [probe, setProbe] = useState(null); // null | "checking" | "closed" | "open"

  // Проба: дёрнуть агента БЕЗ токена. Ждём 401/403 — доказывает, что закрыт.
  const runProbe = async () => {
    setProbe("checking");
    try {
      const bare = new Client({ apiUrl: API_URL });
      await bare.threads.search({ limit: 1 });
      setProbe("open"); // пустил без токена — плохо
    } catch (err) {
      const code = err?.status ?? err?.response?.status;
      setProbe(code === 401 || code === 403 ? "closed" : "error");
    }
  };

  return (
    <div className="gate">
      <div className="gate-card">
        <div className="brand">
          <span className="brand-mark" />
          <div>
            <h1>Пульт заказчика</h1>
            <p>customer_agent · сквозная проверка</p>
          </div>
        </div>

        <label className="field">
          <span>JWT заказчика</span>
          <textarea
            value={jwt}
            onChange={(e) => setJwt(e.target.value)}
            placeholder="вставь токен из логина в акселераторе"
            spellCheck={false}
            rows={4}
          />
          <small>Уходит один раз — в заголовке Authorization. Хук агента разложит его графу сам.</small>
        </label>

        <button className="btn primary block" disabled={!jwt.trim()} onClick={() => onEnter(jwt.trim())}>
          Войти в чат
        </button>

        <div className="probe">
          <button className="btn ghost" onClick={runProbe}>
            {probe === "checking" ? "Проверяю…" : "Проба без токена"}
          </button>
          {probe === "closed" && <span className="tag ok">агент закрыт — 401/403 ✓</span>}
          {probe === "open" && <span className="tag bad">ПУСТИЛ без токена — AUTH_ENABLED?</span>}
          {probe === "error" && <span className="tag warn">неожиданный ответ</span>}
        </div>
      </div>
    </div>
  );
}

// ─── главный экран чата ─────────────────────────────────────────────────────
function Console({ jwt, onLogout }) {
  const [statuses, setStatuses] = useState([]);   // {stage,phase,text} | {token}
  const [threads, setThreads] = useState([]);
  const [threadId, setThreadId] = useState(null);
  const [tab, setTab] = useState("status");
  const [freeText, setFreeText] = useState("");
  // Потокенный стрим в typing-баббле. Текст шага («Пишу ТЗ…») берём из
  // activeStages — той же логики, что и закреп сверху, иначе параллельный
  // create_project|done гасит точки, пока generate_spec ещё идёт.
  const [typed, setTyped] = useState("");
  const stitchGraph = useRef(false);
  const bottomRef = useRef(null);

  // Клиент с токеном — для списка/истории тредов (то, что не через useStream).
  const client = useRef(new Client({ apiUrl: API_URL, defaultHeaders: { Authorization: `Bearer ${jwt}` } }));

  // Официальный хук. apiUrl = прокси, токен в defaultHeaders, статусы в onCustomEvent.
  const thread = useStream({
    apiUrl: API_URL,
    assistantId: ASSISTANT_ID,
    defaultHeaders: { Authorization: `Bearer ${jwt}` },
    messagesKey: "messages",
    threadId,
    onThreadId: setThreadId,
    streamMode: ["custom", "updates", "messages"],
    // ТВОИ статусы прилетают сюда: {stage,phase,text} и зарезервированный {token}
    onCustomEvent: (data) => {
      if (data && typeof data === "object") {
        if ("stage" in data) {
          if (data.stage === "load_projects") stitchGraph.current = true;
          setStatuses((s) => [{ kind: "status", ...data, ts: Date.now() }, ...s]);
          // Новый шаг — обнуляем накопленные токены; «done» сам по себе live
          // не трогает (см. activeStages ниже).
          if (data.phase === "start") setTyped("");
        } else if ("token" in data) {
          setStatuses((s) => [{ kind: "token", text: data.token, ts: Date.now() }, ...s]);
          setTyped((t) => t + data.token);
        }
      }
    },
    onError: (err) => {
      const code = err?.status ?? err?.response?.status;
      setStatuses((s) => [{ kind: "error", text: `Ошибка ${code ?? ""}: ${err?.message ?? err}`, ts: Date.now() }, ...s]);
    },
  });

  const loadThreads = useCallback(async () => {
    try {
      const list = await client.current.threads.search({ limit: 50 });
      setThreads(list);
    } catch (err) {
      setStatuses((s) => [{ kind: "error", text: "Список тредов: " + (err?.message ?? err), ts: Date.now() }, ...s]);
    }
  }, []);

  useEffect(() => { loadThreads(); }, [loadThreads]);
  // Страховка: если рана закончился (в том числе с ошибкой) без "done" —
  // индикатор не должен зависать навечно.
  useEffect(() => { if (!thread.isLoading) setTyped(""); }, [thread.isLoading]);

  // Новый чат: пустой input — граф сам пойдёт за проектами (нужен токен → в config).
  const startNew = () => {
    setThreadId(null);
    setStatuses([]);
    setTyped("");
    stitchGraph.current = false;
    thread.submit(
      { messages: [] },
      { config: { configurable: { user_token: jwt } }, streamMode: ["custom", "updates", "messages"] }
    );
    setTimeout(loadThreads, 1500);
  };

  // Ответ на паузу: кнопка → resume:{id}; текст → resume:{text}. Токен в config.
  const reply = (payload) => {
    setTyped("");
    thread.submit(undefined, {
      command: { resume: payload },
      config: { configurable: { user_token: jwt } },
      streamMode: ["custom", "updates", "messages"],
    });
    setTimeout(loadThreads, 1500);
  };

  const openThread = (id) => {
    setThreadId(id);
    setStatuses([]);
    setTyped("");
  };

  // Незавершённые шаги (start без своего done) — чтобы не тонули под лавиной
  // токенов, которые прилетают позже и наверх (список newest-first).
  // Та же логика кормит и typing-баббл в чате, и закреп в сайдбаре.
  const activeStages = [];
  const seenStages = new Set();
  for (const s of statuses) {
    if (s.kind !== "status" || seenStages.has(s.stage)) continue;
    seenStages.add(s.stage);
    if (s.phase === "start") activeStages.push(s);
  }
  const live = activeStages.length
    ? { label: activeStages.map((s) => s.text).filter(Boolean).join(" · "), typed }
    : null;

  useEffect(() => { bottomRef.current?.scrollIntoView({ behavior: "smooth" }); }, [thread.messages, thread.interrupt, live]);

  const interrupt = thread.interrupt;           // текущая пауза (Ask), если есть
  const ask = interrupt?.value ?? null;
  const messages = thread.messages ?? [];

  return (
    <div className="app">
      {/* левая колонка */}
      <aside className="rail">
        <div className="rail-head">
          <span className="brand-mark small" />
          <span className="rail-title">customer_agent</span>
          <button className="btn ghost xs" onClick={onLogout} title="Сменить токен">выйти</button>
        </div>

        <div className="stitches">
          <Stitch on={true} label="UI → agent" hint="прокси видит сервер" />
          <Stitch on={!thread.error} label="agent → backend" hint="authenticate пропустил" bad={!!thread.error} />
          <Stitch on={stitchGraph.current} label="graph → API" hint="токен дошёл до графа" />
          <Stitch on={threads.length >= 0} label="треды" hint={`видно моих: ${threads.length}`} />
        </div>

        <button className="btn primary block" onClick={startNew} disabled={thread.isLoading}>
          {thread.isLoading ? "агент работает…" : "Новый чат"}
        </button>

        <div className="rail-section">
          <div className="rail-section-head">
            <span>Мои треды</span>
            <button className="btn ghost xs" onClick={loadThreads}>обновить</button>
          </div>
          <div className="thread-list">
            {threads.length === 0 && <div className="muted sm">тредов пока нет</div>}
            {threads.map((t) => (
              <button
                key={t.thread_id}
                className={"thread-row" + (t.thread_id === threadId ? " active" : "")}
                onClick={() => openThread(t.thread_id)}
                title={t.thread_id}
              >
                <span className="thread-title">{threadLabel(t)}</span>
                <span className="thread-meta">
                  {formatWhen(t.created_at)} · {STATUS_LABELS[t.status] ?? t.status ?? ""}
                </span>
              </button>
            ))}
          </div>
        </div>
      </aside>

      {/* центр — диалог */}
      <main className="chat">
        <div className="chat-scroll">
          {messages.length === 0 && !ask && (
            <div className="empty">
              Нажми <b>«Новый чат»</b>. Первое сообщение можно не писать —<br />
              агент сам покажет твои проекты.
            </div>
          )}

          {messages.map((m, i) => {
            const who = m.type === "human" ? "user" : "assistant";
            const text = typeof m.content === "string" ? m.content : JSON.stringify(m.content);
            if (!text) return null;
            return (
              <div key={m.id ?? i} className={"msg " + who}>
                <div className="who">{who === "user" ? "вы" : "ассистент"}</div>
                <div className="bubble">{text}</div>
              </div>
            );
          })}

          {!ask && live && (
            <div className="msg assistant">
              <div className="who">ассистент</div>
              <div className="bubble typing">
                <div className="typing-label">
                  <span className="dots"><span /><span /><span /></span>
                  {live.label}
                </div>
                {live.typed && <div className="typing-text">{live.typed}</div>}
              </div>
            </div>
          )}

          {ask && <AskWidget ask={ask} onReply={reply} disabled={thread.isLoading} />}
          <div ref={bottomRef} />
        </div>
      </main>

      {/* право — статусы */}
      <aside className="side">
        <div className="tabs">
          <button className={tab === "status" ? "on" : ""} onClick={() => setTab("status")}>Статусы</button>
          <button className={tab === "log" ? "on" : ""} onClick={() => setTab("log")}>Лог</button>
        </div>

        {tab === "status" && (
          <div className="side-body">
            {statuses.length === 0 && <div className="muted sm">Здесь пойдут live-статусы агента: stage · phase · text.</div>}
            {activeStages.length > 0 && (
              <div className="active-pin">
                {activeStages.map((s) => (
                  <div key={"active-" + s.stage} className="status-row active">
                    <span className="ph start pulse">идёт</span>
                    <span className="dots"><span /><span /><span /></span>
                    <span className="stage">{s.stage}</span>
                    <span className="stx">{s.text}</span>
                  </div>
                ))}
              </div>
            )}
            {statuses.filter((s) => s.kind !== "error").map((s, i) => (
              <div key={s.ts + "-" + i} className="status-row">
                {s.kind === "token" ? (
                  <><span className="ph token">token</span><span className="mono violet">{s.text}</span></>
                ) : (
                  <>
                    <span className={"ph " + (s.phase === "start" ? "start" : "done")}>{s.phase}</span>
                    <span className="stage">{s.stage}</span>
                    <span className="stx">{s.text}</span>
                  </>
                )}
              </div>
            ))}
          </div>
        )}

        {tab === "log" && (
          <div className="side-body">
            {statuses.filter((s) => s.kind === "error").length === 0 && <div className="muted sm">ошибок нет</div>}
            {statuses.filter((s) => s.kind === "error").map((s, i) => (
              <div key={s.ts + "-" + i} className="log-row err">{s.text}</div>
            ))}
          </div>
        )}
      </aside>
    </div>
  );
}

function Stitch({ on, bad, label, hint }) {
  const cls = bad ? "bad" : on ? "ok" : "idle";
  return (
    <div className={"stitch " + cls}>
      <span className="dot" />
      <span className="stitch-txt">
        <b>{label}</b>
        <small>{hint}</small>
      </span>
    </div>
  );
}

// Ask — весь контракт с фронтом: message + (choices → кнопки | пусто → поле).
function AskWidget({ ask, onReply, disabled }) {
  const [text, setText] = useState("");
  const choices = Array.isArray(ask.choices) ? ask.choices : [];
  const hasData = ask.data && Object.keys(ask.data).length > 0;

  return (
    <div className="ask">
      <div className="ask-kind">пауза · {ask.kind ?? "?"}</div>
      <div className="ask-msg">{ask.message}</div>

      {choices.length > 0 ? (
        <div className="choices">
          {choices.map((c) => (
            <button key={String(c.id)} className="btn choice" disabled={disabled} onClick={() => onReply({ id: c.id })}>
              {c.title ?? String(c.id)}
            </button>
          ))}
        </div>
      ) : (
        <div className="ask-free">
          <input
            value={text}
            disabled={disabled}
            placeholder="ответьте текстом…"
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && text.trim()) { onReply({ text: text.trim() }); setText(""); } }}
          />
          <button className="btn primary" disabled={disabled || !text.trim()} onClick={() => { onReply({ text: text.trim() }); setText(""); }}>
            Отправить
          </button>
        </div>
      )}

      {hasData && (
        <details className="ask-data">
          <summary>данные ({Object.keys(ask.data).length})</summary>
          <pre>{JSON.stringify(ask.data, null, 2)}</pre>
        </details>
      )}
    </div>
  );
}

export default function App() {
  const [jwt, setJwt] = useState(null);
  if (!jwt) return <Gate onEnter={setJwt} />;
  return <Console jwt={jwt} onLogout={() => setJwt(null)} />;
}
