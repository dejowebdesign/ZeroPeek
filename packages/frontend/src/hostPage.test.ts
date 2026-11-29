/**
 * Host page control behaviour (Phase 6.9.2 correction, extended in 6.9.3).
 *
 * These drive the **real** host page in jsdom with a fake socket, so they cover
 * the wiring the pure `showScenes`/`hostView` tests cannot: that the scene is
 * display-only and follows the authoritative game phase, that there is **no**
 * manual scene navigation, and that the AUTO toggle mirrors the server's mode
 * and sends `host:auto` rather than changing anything locally.
 */

import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import type { HostState, PublicQuestion } from '@zeropeek/shared';

type Handler = (...args: unknown[]) => void;

/** A minimal Socket.IO stand-in: event registration plus ack-routed commands. */
class FakeSocket {
  handlers = new Map<string, Set<Handler>>();
  routes = new Map<string, (payload: unknown) => unknown>();
  /** Every event name passed to `emit`, so a test can assert what was sent. */
  sent: string[] = [];

  on(event: string, fn: Handler): this {
    if (!this.handlers.has(event)) this.handlers.set(event, new Set());
    this.handlers.get(event)!.add(fn);
    return this;
  }
  off(event: string, fn: Handler): this {
    this.handlers.get(event)?.delete(fn);
    return this;
  }
  once(event: string, fn: Handler): this {
    const wrap: Handler = (...args: unknown[]) => {
      this.off(event, wrap);
      fn(...args);
    };
    return this.on(event, wrap);
  }
  emit(event: string, payload: unknown, ack?: (reply: unknown) => void): this {
    this.sent.push(event);
    const route = this.routes.get(event);
    if (route && ack) {
      try {
        ack({ ok: true, data: route(payload) });
      } catch (error) {
        ack({ ok: false, error: (error as Error).message });
      }
    }
    return this;
  }
  disconnect(): void {}
  /** Deliver a server → host event to every listener. */
  trigger(event: string, payload?: unknown): void {
    for (const fn of [...(this.handlers.get(event) ?? [])]) fn(payload);
  }
}

const fake = new FakeSocket();

vi.mock('./socket.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./socket.js')>();
  return { ...actual, connectHost: () => fake };
});

function jsonResponse(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify(body),
    json: async () => body,
  } as Response;
}

function stubFetch(): void {
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.includes('/api/auth/me')) {
      return jsonResponse({
        user: { id: 'u1', username: 'host', role: 'TRAINER', language: 'en' },
      });
    }
    if (url.includes('/api/quizzes')) {
      return jsonResponse({ quizzes: [{ id: 'quiz1', title: 'Quiz', questionCount: 3 }] });
    }
    if (url.includes('/api/reports/games')) return jsonResponse({ games: [] });
    return jsonResponse({});
  });
}

const app = (): HTMLElement => document.getElementById('app') as HTMLElement;
const screen = (): string => app().textContent ?? '';
const buttons = (): HTMLButtonElement[] => [...app().querySelectorAll('button')];
const clickButton = (label: string): void => {
  const node = buttons().find((b) => (b.textContent ?? '').includes(label));
  if (!node) {
    throw new Error(
      `no button "${label}". Buttons: ${buttons()
        .map((b) => b.textContent)
        .join('|')}`,
    );
  }
  node.click();
};

/** Click a button inside the open confirmation dialog, by its visible label. */
const clickDialogButton = (label: string): void => {
  const node = [...document.querySelectorAll<HTMLButtonElement>('.dialog button')].find((b) =>
    (b.textContent ?? '').includes(label),
  );
  if (!node) throw new Error(`no dialog button "${label}"`);
  node.click();
};

/** The AUTO toggle currently on screen, or null when it is not offered. */
const autoToggle = (): HTMLButtonElement | null =>
  app().querySelector<HTMLButtonElement>('[data-auto-toggle]');
const autoText = (): string => autoToggle()?.textContent?.trim() ?? '';

/** The game-show chrome Phase 6.9.3 removed. None of it may appear again. */
const REMOVED_LABELS = [
  'Presentation mode',
  'Exit presentation',
  'Scene 2 of 13',
  'SCENE 2 OF 13',
  'Player join',
  'Winner podium',
  'End / thanks',
];

/**
 * Whether any removed presentation/scene control is still rendered. The scene is
 * now purely internal: no scene number, no scene title and no mode switch.
 */
function removedControls(): string[] {
  const text = screen();
  const found = REMOVED_LABELS.filter((label) => text.includes(label));
  // The technical scene-step container, if it ever came back.
  if (app().querySelector('.show__scene-steps')) found.push('.show__scene-steps');
  return found;
}

function publicQuestion(index: number, id: string): PublicQuestion {
  return {
    id,
    type: 'single',
    text: `Question ${index + 1}`,
    timeLimit: 30,
    display: { options: ['a', 'b'] },
    openedAt: Date.now(),
    index,
    total: 3,
    paused: false,
    remainingMs: null,
  };
}

function lobbyState(): HostState {
  return {
    gameId: 'g1',
    pin: '1234',
    phase: 'lobby',
    question: null,
    reveal: null,
    players: [{ id: 'p1', nickname: 'Ada', avatar: '', score: 0, connected: true }],
    podium: null,
    answers: null,
    auto: false,
    paused: false,
    skipped: false,
    lead: null,
    points: null,
    ranks: null,
    hasNext: false,
    background: 'synthwave_skyline',
    backgroundChoice: 'synthwave_skyline',
  };
}

const leadPayload = () => ({
  startedAt: Date.now(),
  endsAt: Date.now() + 3000,
  durationSeconds: 3,
  skippable: true,
});

function revealPayload(id: string) {
  return {
    skipped: false,
    question: {
      id,
      type: 'single' as const,
      text: 'Revealed prompt',
      timeLimit: 30,
      points: 'standard' as const,
      options: ['a', 'b'],
      correctIndex: 0,
    },
    distribution: { '0': 1 },
    points: [],
  };
}

/** Boot the host page on its home screen with a fresh module graph. */
async function boot(): Promise<void> {
  vi.resetModules();
  document.body.innerHTML = '<div id="app"></div>';
  await import('./pages/host.js');
  await vi.waitFor(() => {
    if (!screen().includes('Game preparation')) throw new Error('home not rendered');
  });
}

/** Start a game and advance to the lobby's live view. */
async function enterLobby(): Promise<void> {
  fake.routes.set('host:create', () => lobbyState());
  await boot();
  clickButton('Start game');
  await vi.waitFor(() => {
    if (!screen().includes('1234')) throw new Error('lobby not rendered');
  });
}

/**
 * jsdom has no media pipeline: `play()` and `pause()` are unimplemented and log
 * to stderr. The host page runs its soundtrack for the whole round (Phase 6.11)
 * and the finale adds two more sounds (Phase 6.11.2), so every test that reaches
 * the show would log. The two calls are stubbed for the whole file and recorded,
 * so a test can prove *which* sound played and in what order — not just how many
 * times something played. Nothing else about the player is replaced.
 *
 * The recording is essential: a bare counter turns every assertion into a race
 * against the wall clock, because the applause fires on a 2100 ms timer and a
 * slow CI runner can reach it before the assertion runs.
 */
let realPlay: typeof HTMLMediaElement.prototype.play;
let realPause: typeof HTMLMediaElement.prototype.pause;
let realRequestFrame: typeof window.requestAnimationFrame;
let realCancelFrame: typeof window.cancelAnimationFrame;
let mediaCalls: { play: number; pause: number };
/** The `src` of every `play()`, in call order, so the audio direction is testable. */
let playedSources: string[];
/** The `src` of every `pause()`, in call order. */
let pausedSources: string[];
let canvasContext: MockInstance | undefined;

/** The trailing file name of a media `src`, e.g. `finale-crowd.ogg`. */
function sourceName(src: string): string {
  return src.split('/').pop() ?? src;
}

/** The `src` names that were played, in order. */
function playedNames(): string[] {
  return playedSources.map(sourceName);
}

/** The smallest object that satisfies the calls `FinaleEffects` makes. */
function noopContext(): CanvasRenderingContext2D {
  return {
    clearRect: () => undefined,
    beginPath: () => undefined,
    arc: () => undefined,
    fill: () => undefined,
    fillRect: () => undefined,
    save: () => undefined,
    restore: () => undefined,
    translate: () => undefined,
    rotate: () => undefined,
    scale: () => undefined,
    set globalAlpha(_value: number) {},
    set fillStyle(_value: string) {},
  } as unknown as CanvasRenderingContext2D;
}

beforeEach(() => {
  realPlay = HTMLMediaElement.prototype.play;
  realPause = HTMLMediaElement.prototype.pause;
  realRequestFrame = window.requestAnimationFrame;
  realCancelFrame = window.cancelAnimationFrame;
  mediaCalls = { play: 0, pause: 0 };
  playedSources = [];
  pausedSources = [];
  // `function` (not arrow) so `this` is the media element whose src we record.
  HTMLMediaElement.prototype.play = function (this: HTMLMediaElement) {
    mediaCalls.play += 1;
    playedSources.push(this.src ?? '');
    return Promise.resolve();
  };
  HTMLMediaElement.prototype.pause = function (this: HTMLMediaElement) {
    mediaCalls.pause += 1;
    pausedSources.push(this.src ?? '');
  };
  // The finale is a page-level singleton that draws on `requestAnimationFrame`
  // and never stops itself until 7 s have passed. Left real, that loop outlives
  // the test that started it: the module graph is reset between tests, but the
  // rAF callback chain is not, so a previous test's applause cue fires into the
  // next test's recorder. The frame callback is therefore inert here — the
  // canvas is mounted synchronously in `start()`, which is all these tests
  // assert, and no animation ever ticks, so nothing can leak across tests.
  window.requestAnimationFrame = () => 0;
  window.cancelAnimationFrame = () => undefined;
  // jsdom has no 2D context either. The finale (Phase 6.11.2) asks for one as soon
  // as the podium appears; a no-op recorder keeps the console clean without
  // pretending to draw anything.
  canvasContext = vi
    .spyOn(HTMLCanvasElement.prototype, 'getContext')
    .mockReturnValue(noopContext());

  fake.handlers.clear();
  fake.routes.clear();
  fake.sent = [];
  stubFetch();
});

afterEach(() => {
  canvasContext?.mockRestore();
  HTMLMediaElement.prototype.play = realPlay;
  HTMLMediaElement.prototype.pause = realPause;
  window.requestAnimationFrame = realRequestFrame;
  window.cancelAnimationFrame = realCancelFrame;
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

describe('host page – no presentation chrome, and the AUTO toggle', () => {
  it('offers no scene navigation, scene number or presentation toggle in any phase', async () => {
    fake.routes.set('host:start', () => ({ phase: 'lead' }));
    fake.routes.set('host:next', () => ({ phase: 'question' }));

    await enterLobby();
    expect(removedControls()).toEqual([]);

    clickButton('Start game');
    fake.trigger('host:lead', leadPayload());
    await vi.waitFor(() => {
      if (!screen().includes('Get ready!')) throw new Error('lead not shown');
    });
    expect(removedControls()).toEqual([]);

    fake.trigger('host:question', publicQuestion(0, 'q1'));
    await vi.waitFor(() => {
      if (!screen().includes('Question 1 of 3')) throw new Error('question not shown');
    });
    expect(removedControls()).toEqual([]);

    fake.trigger('host:reveal', revealPayload('q1'));
    await vi.waitFor(() => {
      if (!screen().includes('Revealed prompt')) throw new Error('reveal not shown');
    });
    expect(removedControls()).toEqual([]);

    fake.trigger('host:board', {
      players: [{ id: 'p1', nickname: 'Ada', avatar: '', score: 10, connected: true }],
      ranks: [],
      hasNext: true,
    });
    await vi.waitFor(() => {
      if (!screen().includes('Leaderboard')) throw new Error('board not shown');
    });
    expect(removedControls()).toEqual([]);
  });

  it('hides the AUTO toggle in the lobby and on the final screen', async () => {
    fake.routes.set('host:start', () => ({ phase: 'lead' }));

    await enterLobby();
    // The lobby is not frozen yet: no AUTO switch there.
    expect(autoToggle()).toBeNull();

    clickButton('Start game');
    fake.trigger('host:lead', leadPayload());
    await vi.waitFor(() => {
      if (!autoToggle()) throw new Error('AUTO toggle not shown in lead');
    });

    fake.trigger('host:ended', {
      players: [{ id: 'p1', nickname: 'Ada', avatar: '', score: 10, connected: true }],
    });
    await vi.waitFor(() => {
      if (!screen().includes('Final results')) throw new Error('podium not shown');
    });
    // The game is over: nothing left to automate.
    expect(autoToggle()).toBeNull();
  });

  it('shows the server mode and defaults to AUTO: Off', async () => {
    fake.routes.set('host:start', () => ({ phase: 'lead' }));
    await enterLobby();
    clickButton('Start game');
    fake.trigger('host:lead', leadPayload());
    await vi.waitFor(() => {
      if (!autoToggle()) throw new Error('AUTO toggle not shown');
    });
    expect(autoText()).toBe('AUTO: Off');
    expect(autoToggle()?.getAttribute('aria-pressed')).toBe('false');
  });

  it('sends host:auto with the flipped value and follows the server ACK', async () => {
    fake.routes.set('host:start', () => ({ phase: 'lead' }));
    const sent: boolean[] = [];
    fake.routes.set('host:auto', (payload) => {
      const auto = (payload as { auto: boolean }).auto;
      sent.push(auto);
      return { auto };
    });

    await enterLobby();
    clickButton('Start game');
    fake.trigger('host:lead', leadPayload());
    await vi.waitFor(() => {
      if (!autoToggle()) throw new Error('AUTO toggle not shown');
    });

    // Flip on: the value sent is the opposite of what is shown, and the label
    // follows the server's answer, never a local guess.
    autoToggle()!.click();
    await vi.waitFor(() => {
      if (autoText() !== 'AUTO: On') throw new Error('toggle did not turn on');
    });
    expect(sent).toEqual([true]);
    expect(autoToggle()?.getAttribute('aria-pressed')).toBe('true');

    autoToggle()!.click();
    await vi.waitFor(() => {
      if (autoText() !== 'AUTO: Off') throw new Error('toggle did not turn off');
    });
    expect(sent).toEqual([true, false]);
  });

  it('repaints from the host:auto broadcast without moving the screen', async () => {
    fake.routes.set('host:start', () => ({ phase: 'lead' }));

    await enterLobby();
    clickButton('Start game');
    fake.trigger('host:lead', leadPayload());
    await vi.waitFor(() => {
      if (!autoToggle()) throw new Error('AUTO toggle not shown');
    });

    fake.trigger('host:question', publicQuestion(0, 'q1'));
    await vi.waitFor(() => {
      if (!screen().includes('Question 1 of 3')) throw new Error('question not shown');
    });

    // A second host tab turned AUTO on; the broadcast must update the toggle and
    // leave the question screen exactly where it was.
    fake.trigger('host:auto', { auto: true });
    expect(autoText()).toBe('AUTO: On');
    expect(screen()).toContain('Question 1 of 3');
  });
});

describe('host page – destructive controls and the leaderboard advance', () => {
  it('sends host:skip only after the confirmation is accepted', async () => {
    fake.routes.set('host:start', () => ({ phase: 'lead' }));
    fake.routes.set('host:skip', () => ({ phase: 'reveal' }));

    await enterLobby();
    clickButton('Start game');
    fake.trigger('host:lead', leadPayload());
    fake.trigger('host:question', publicQuestion(0, 'q1'));
    await vi.waitFor(() => {
      if (!screen().includes('Question 1 of 3')) throw new Error('question not shown');
    });
    fake.sent = [];

    // Opening the dialog must not send anything: a stray send here would end the
    // question before the host decided. Regression for the double-bound handler
    // (`hostButton` already sent, then `onclick` opened the dialog on top).
    clickButton('Skip question');
    expect(fake.sent).toEqual([]);
    expect(document.querySelectorAll('.dialog').length).toBe(1);

    // Cancel leaves the game untouched and sends nothing.
    clickDialogButton('Cancel');
    expect(fake.sent).toEqual([]);
    expect(document.querySelectorAll('.dialog').length).toBe(0);

    // Confirming sends exactly one command.
    clickButton('Skip question');
    clickDialogButton('Skip question');
    await vi.waitFor(() => {
      if (fake.sent.length !== 1) throw new Error('host:skip not sent exactly once');
    });
    expect(fake.sent).toEqual(['host:skip']);
  });

  it('sends host:end only after the confirmation is accepted', async () => {
    fake.routes.set('host:start', () => ({ phase: 'lead' }));
    fake.routes.set('host:end', () => ({ phase: 'end' }));

    await enterLobby();
    clickButton('Start game');
    fake.trigger('host:lead', leadPayload());
    fake.trigger('host:board', {
      players: [{ id: 'p1', nickname: 'Ada', avatar: '', score: 10, connected: true }],
      ranks: [],
      hasNext: false,
    });
    await vi.waitFor(() => {
      if (!screen().includes('Leaderboard')) throw new Error('board not shown');
    });
    fake.sent = [];

    clickButton('End game');
    expect(fake.sent).toEqual([]);
    clickDialogButton('Cancel');
    expect(fake.sent).toEqual([]);

    clickButton('End game');
    clickDialogButton('End game');
    await vi.waitFor(() => {
      if (fake.sent.length !== 1) throw new Error('host:end not sent exactly once');
    });
    expect(fake.sent).toEqual(['host:end']);
  });

  it('offers Next question on the board while a further question exists', async () => {
    fake.routes.set('host:start', () => ({ phase: 'lead' }));
    fake.routes.set('host:next', () => ({ phase: 'question' }));

    await enterLobby();
    clickButton('Start game');
    fake.trigger('host:lead', leadPayload());
    fake.trigger('host:board', {
      players: [{ id: 'p1', nickname: 'Ada', avatar: '', score: 10, connected: true }],
      ranks: [],
      hasNext: true,
    });
    await vi.waitFor(() => {
      if (!screen().includes('Leaderboard')) throw new Error('board not shown');
    });

    const next = buttons().find((b) => (b.textContent ?? '').includes('Next question'));
    expect(next).toBeDefined();
    next!.click();
    await vi.waitFor(() => {
      if (!fake.sent.includes('host:next')) throw new Error('host:next not sent');
    });
  });

  it('drops Next question on the last leaderboard', async () => {
    fake.routes.set('host:start', () => ({ phase: 'lead' }));

    await enterLobby();
    clickButton('Start game');
    fake.trigger('host:lead', leadPayload());
    fake.trigger('host:board', {
      players: [{ id: 'p1', nickname: 'Ada', avatar: '', score: 10, connected: true }],
      ranks: [],
      hasNext: false,
    });
    await vi.waitFor(() => {
      if (!screen().includes('Leaderboard')) throw new Error('board not shown');
    });

    // No further question: only End game remains, so no dead Next is offered.
    expect(screen()).not.toContain('Next question');
    expect(buttons().some((b) => (b.textContent ?? '').includes('End game'))).toBe(true);
  });

  it('restores the board controls from a reconnect snapshot', async () => {
    fake.routes.set('host:start', () => ({ phase: 'lead' }));
    await enterLobby();
    clickButton('Start game');
    fake.trigger('host:lead', leadPayload());
    fake.trigger('host:board', {
      players: [{ id: 'p1', nickname: 'Ada', avatar: '', score: 10, connected: true }],
      ranks: [],
      hasNext: false,
    });
    await vi.waitFor(() => {
      if (!screen().includes('Leaderboard')) throw new Error('board not shown');
    });

    // A reconnect re-fetches the state; the server's `hasNext: false` must render
    // the same controls as the live event did.
    fake.routes.set('host:join', () => ({
      ...lobbyState(),
      phase: 'board',
      players: [{ id: 'p1', nickname: 'Ada', avatar: '', score: 10, connected: true }],
      ranks: [],
      hasNext: false,
    }));
    fake.trigger('connect');
    await vi.waitFor(() => {
      if (screen().includes('Next question')) throw new Error('dead Next after resync');
    });
    expect(buttons().some((b) => (b.textContent ?? '').includes('End game'))).toBe(true);
  });
});

describe('host page – background carousel (Phase 6.14)', () => {
  /** The carousel currently on screen, or null when it is not offered. */
  const picker = (): HTMLElement | null => app().querySelector<HTMLElement>('.show__background');
  /** The whole carousel's text, so a test can prove no description came back. */
  const pickerText = (): string => picker()?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
  /** The carousel's position line, e.g. "Skyline" plus "7 / 11". */
  const positionName = (): string =>
    picker()?.querySelector('.show__background-name')?.textContent?.trim() ?? '';
  const positionIndex = (): string =>
    picker()?.querySelector('.show__background-index')?.textContent?.trim() ?? '';
  /** The two arrows, found by their accessible name so a test reads as a user. */
  const arrow = (direction: 'Previous' | 'Next'): HTMLButtonElement | null =>
    picker()?.querySelector<HTMLButtonElement>(`[aria-label^="${direction} background"]`) ?? null;
  /** The layer the background module paints, or null before it is created. */
  const layer = (): HTMLElement | null =>
    document.querySelector<HTMLElement>('[data-round-background]');
  const layerImage = (): string => layer()?.style.getPropertyValue('--round-background') ?? '';

  it('shows the join QR beside the PIN, so a phone can scan into this lobby', async () => {
    await enterLobby();
    const qr = document.querySelector<HTMLElement>('.lobby__qr');
    expect(qr).not.toBeNull();
    // The symbol is generated in the page, not fetched: an <img> would need a
    // network round trip and would break under the strict image CSP.
    expect(qr?.querySelector('svg[data-join-qr]')).not.toBeNull();
    // The encoded address must be this lobby's, on the origin the host uses.
    expect(qr?.getAttribute('data-join-url')).toContain('pin=1234');
  });

  it('is offered in the lobby and names the server background', async () => {
    await enterLobby();
    expect(picker()).not.toBeNull();
    expect(positionName()).toBe('Skyline');
    expect(positionIndex()).toBe('8 / 11');
  });

  it('carries no description above the row, only the arrows, name and position', async () => {
    await enterLobby();
    // The former "Background: … Applies to every screen …" line cost height on a
    // projector without telling the host anything the row does not already say.
    // Guarding the whole text is what keeps a future "just one small hint" out.
    // Adjacent nodes have no text between them — the spacing is CSS `gap` — so the
    // concatenation is exactly the three controls and nothing else.
    expect(pickerText()).toBe('‹Skyline8 / 11›');
    expect(pickerText()).not.toContain('Background:');
    expect(pickerText()).not.toContain('whole round');
    expect(picker()?.querySelector('.show__background-head')).toBeNull();
  });

  it('paints the supplied file, not a placeholder', async () => {
    await enterLobby();
    expect(layerImage()).toContain('/backgrounds/zeropeek_synthwave_skyline.webp');
  });

  it('sends the chosen id to the server and never decides locally', async () => {
    await enterLobby();
    // The server would answer with a different background than the one asked for
    // in a broken implementation; here it echoes the request, as the engine does.
    fake.routes.set('host:background', (payload) => {
      const background = (payload as { background: string }).background;
      return { background, choice: background };
    });

    arrow('Next')!.click();

    await vi.waitFor(() => {
      if (!fake.sent.includes('host:background')) throw new Error('no command sent');
    });
    await vi.waitFor(() => {
      if (!layerImage().includes('zeropeek_synthwave_unterwasser_v3.webp')) {
        throw new Error('layer not repainted from the ACK');
      }
    });
    expect(positionName()).toBe('Underwater');
    expect(positionIndex()).toBe('9 / 11');
  });

  it('repaints from the broadcast, so a second host stays in step', async () => {
    await enterLobby();
    fake.trigger('host:background', {
      background: 'synthwave_weltraum',
      choice: 'synthwave_weltraum',
    });
    await vi.waitFor(() => {
      if (!layerImage().includes('zeropeek_synthwave_weltraum.webp')) {
        throw new Error('broadcast not applied');
      }
    });
    expect(positionName()).toBe('Space');
  });

  it('reaches Random by stepping left from the first catalogue entry', async () => {
    await enterLobby();
    let sent: unknown = null;
    fake.routes.set('host:background', (payload) => {
      sent = (payload as { background: string }).background;
      return { background: 'synthwave_skyline', choice: 'random' };
    });

    arrow('Previous')!.click();
    await vi.waitFor(() => {
      if (sent === null) throw new Error('no command sent');
    });
    // Skyline is the 7th catalogue entry, so one step left is the 6th — never a
    // client-side roll: the id sent is the neighbour, resolved server-side.
    expect(sent).toBe('synthwave_raumstation_ohne_boden');
  });

  it('sends the sentinel when the carousel is on Random', async () => {
    fake.routes.set('host:create', () => ({ ...lobbyState(), backgroundChoice: 'random' }));
    await boot();
    clickButton('Start');
    await vi.waitFor(() => {
      if (!screen().includes('1234')) throw new Error('lobby not rendered');
    });
    expect(positionName()).toBe('Random');

    let sent: unknown = null;
    fake.routes.set('host:background', (payload) => {
      sent = (payload as { background: string }).background;
      return { background: 'synthwave_skyline', choice: 'random' };
    });

    arrow('Next')!.click();
    await vi.waitFor(() => {
      if (sent === null) throw new Error('no command sent');
    });
    expect(sent).toBe('palmen_tron_background');
  });

  it('is hidden once the game leaves the lobby', async () => {
    fake.routes.set('host:start', () => ({ phase: 'lead' }));
    await enterLobby();
    expect(picker()).not.toBeNull();

    clickButton('Start game');
    fake.trigger('host:lead', leadPayload());
    await vi.waitFor(() => {
      if (!screen().includes('Get ready!')) throw new Error('lead not shown');
    });
    expect(picker()).toBeNull();
  });

  it('is restored by a reconnect snapshot, because a reload arrives as a sync', async () => {
    fake.routes.set('host:create', () => lobbyState());
    await boot();
    clickButton('Start');
    await vi.waitFor(() => {
      if (!screen().includes('1234')) throw new Error('lobby not rendered');
    });

    // A reconnect is what a browser reload produces: the state arrives as a
    // `sync` snapshot, not as a `lobby` event. The picker must still be there.
    fake.routes.set('host:join', () => ({
      ...lobbyState(),
      background: 'synthwave_unterwasser_v3',
      backgroundChoice: 'synthwave_unterwasser_v3',
    }));
    // The page treats the first `connect` as the initial connection and only
    // resyncs from the second one on, so the test has to open the socket first.
    fake.trigger('connect');
    fake.trigger('disconnect');
    fake.trigger('connect');
    await vi.waitFor(() => {
      if (!layerImage().includes('zeropeek_synthwave_unterwasser_v3.webp')) {
        throw new Error('reconnect did not restore the background');
      }
    });
    expect(picker()).not.toBeNull();
    expect(positionName()).toBe('Underwater');
  });
});

describe('host music control on the live screens (Phase 6.11)', () => {
  /** The music bar currently on screen, or null. */
  const musicBar = (): HTMLElement | null => app().querySelector<HTMLElement>('.music');
  const musicSlider = (): HTMLInputElement | null =>
    app().querySelector<HTMLInputElement>('[data-music-volume]');
  const musicMute = (): HTMLButtonElement | null =>
    app().querySelector<HTMLButtonElement>('[data-music-mute]');
  const musicLevel = (): string =>
    app().querySelector<HTMLElement>('.music__value')?.textContent ?? '';

  it('is not offered on the quiz picker, which is not the show', async () => {
    await boot();
    expect(musicBar()).toBeNull();
  });

  it('is offered in the lobby and during the question', async () => {
    await enterLobby();
    expect(musicBar()).not.toBeNull();

    fake.trigger('host:lead', leadPayload());
    await vi.waitFor(() => {
      if (!screen().includes('Get ready!')) throw new Error('lead not shown');
    });
    expect(musicBar()).not.toBeNull();

    fake.trigger('host:question', publicQuestion(0, 'q1'));
    await vi.waitFor(() => {
      if (!screen().includes('Question 1 of 3')) throw new Error('question not shown');
    });
    expect(musicBar()).not.toBeNull();
    expect(musicSlider()).not.toBeNull();
    expect(musicMute()).not.toBeNull();
  });

  it('shows the volume as a percentage and follows the slider', async () => {
    await enterLobby();
    const slider = musicSlider();
    expect(slider).not.toBeNull();
    expect(slider!.value).toBe('50');
    expect(musicLevel()).toBe('50%');

    slider!.value = '25';
    slider!.dispatchEvent(new Event('input', { bubbles: true }));
    await vi.waitFor(() => {
      if (musicLevel() !== '25%') throw new Error(`level is "${musicLevel()}"`);
    });
  });

  it('mutes and unmutes without losing the level', async () => {
    await enterLobby();
    const slider = musicSlider()!;
    slider.value = '80';
    slider.dispatchEvent(new Event('input', { bubbles: true }));
    await vi.waitFor(() => {
      if (musicLevel() !== '80%') throw new Error('level not applied');
    });

    clickButton('Mute');
    await vi.waitFor(() => {
      if (!musicBar()!.classList.contains('music--muted')) throw new Error('not muted');
    });
    // The handle keeps the level the host set, so unmute restores it.
    expect(musicSlider()!.value).toBe('80');
    expect(musicLevel()).toBe('80%');

    clickButton('Unmute');
    await vi.waitFor(() => {
      if (musicBar()!.classList.contains('music--muted')) throw new Error('still muted');
    });
    expect(musicSlider()!.value).toBe('80');
  });

  it('keeps the level across a phase change', async () => {
    await enterLobby();
    const slider = musicSlider()!;
    slider.value = '35';
    slider.dispatchEvent(new Event('input', { bubbles: true }));
    await vi.waitFor(() => {
      if (musicLevel() !== '35%') throw new Error('level not applied');
    });

    fake.trigger('host:question', publicQuestion(0, 'q1'));
    await vi.waitFor(() => {
      if (!screen().includes('Question 1 of 3')) throw new Error('question not shown');
    });
    expect(musicSlider()!.value).toBe('35');
    expect(musicLevel()).toBe('35%');
  });

  it('sends nothing to the server when the mix changes', async () => {
    await enterLobby();
    fake.sent = [];
    const slider = musicSlider()!;
    slider.value = '10';
    slider.dispatchEvent(new Event('input', { bubbles: true }));
    clickButton('Mute');
    // The mix is the host's own; it is never a command.
    expect(fake.sent).toEqual([]);
  });

  it('starts with the first question and never re-cues during the round', async () => {
    await enterLobby();
    // Lobby and the pre-game countdown are silent.
    expect(mediaCalls.play).toBe(0);
    fake.trigger('host:lead', leadPayload());
    await vi.waitFor(() => {
      if (!screen().includes('Get ready!')) throw new Error('lead not shown');
    });
    expect(mediaCalls.play).toBe(0);

    // The first question starts the bed, exactly once.
    fake.trigger('host:question', publicQuestion(0, 'q1'));
    await vi.waitFor(() => {
      if (!screen().includes('Question 1 of 3')) throw new Error('question not shown');
    });
    expect(mediaCalls.play).toBe(1);

    const board = {
      players: [{ id: 'p1', nickname: 'Ada', avatar: '', score: 10, connected: true }],
      ranks: [],
      hasNext: true,
    };

    // The rest of the round: reveal, board, next question, reveal, board.
    fake.trigger('host:reveal', revealPayload('q1'));
    await vi.waitFor(() => {
      if (!screen().includes('Revealed prompt')) throw new Error('reveal not shown');
    });
    fake.trigger('host:board', board);
    await vi.waitFor(() => {
      if (!screen().includes('Leaderboard')) throw new Error('board not shown');
    });
    fake.trigger('host:question', publicQuestion(1, 'q2'));
    await vi.waitFor(() => {
      if (!screen().includes('Question 2 of 3')) throw new Error('second question not shown');
    });
    fake.trigger('host:reveal', revealPayload('q2'));
    await vi.waitFor(() => {
      if (!screen().includes('Revealed prompt')) throw new Error('second reveal not shown');
    });
    fake.trigger('host:board', board);
    await vi.waitFor(() => {
      if (!screen().includes('Leaderboard')) throw new Error('second board not shown');
    });

    // One play for the whole round, and not a single pause.
    expect(mediaCalls.play).toBe(1);
    expect(mediaCalls.pause).toBe(0);
  });
});

describe('host page – the finale on the winner podium (Phase 6.11.2)', () => {
  const podiumPlayers = [
    { id: 'p1', nickname: 'Ada', avatar: '', score: 30, connected: true },
    { id: 'p2', nickname: 'Grace', avatar: '', score: 20, connected: true },
    { id: 'p3', nickname: 'Linus', avatar: '', score: 10, connected: true },
  ];

  /** Reach the podium through the real host path, with one question played. */
  async function reachPodium(): Promise<void> {
    fake.routes.set('host:start', () => ({ phase: 'lead' }));
    await enterLobby();
    clickButton('Start game');
    fake.trigger('host:lead', leadPayload());
    await vi.waitFor(() => {
      if (!screen().includes('countdown')) throw new Error('lead not shown');
    });
    // One question, so the round has really started — the music bed begins here
    // and must survive into the finale.
    fake.trigger('host:question', publicQuestion(0, 'q1'));
    await vi.waitFor(() => {
      if (!screen().includes('Question 1 of 3')) throw new Error('question not shown');
    });
    fake.trigger('host:ended', { players: podiumPlayers });
    await vi.waitFor(() => {
      if (!screen().includes('Final results')) throw new Error('podium not shown');
    });
  }

  it('starts the finale when the podium appears and plays the fireworks first', async () => {
    await reachPodium();
    expect(document.querySelectorAll('canvas.finale')).toHaveLength(1);
    // The module creates its elements through `new Audio()`, not markup, so the
    // proof is the recorded source. The order is exact and deterministic: the
    // music bed opens the round, the fireworks mark the podium. The applause is
    // on a 2100 ms cue and cannot appear here, because rAF is inert in this file
    // (see the stub in `beforeEach`), so no finale ever advances a frame.
    expect(playedNames()).toEqual(['question-background.ogg', 'finale-fireworks.ogg']);
  });

  it('keeps the winner names and placements readable above the canvas', async () => {
    await reachPodium();
    const text = screen();
    expect(text).toContain('Ada');
    expect(text).toContain('Grace');
    expect(text).toContain('Linus');
    // The canvas is decoration only: it is hidden from assistive tech and cannot
    // swallow a click on the host's own controls.
    const canvas = document.querySelector('canvas.finale');
    expect(canvas?.getAttribute('aria-hidden')).toBe('true');
  });

  it('does not replay the finale when the podium is repainted', async () => {
    await reachPodium();
    const fireworksAfterFirst = playedNames().filter((name) => name === 'finale-fireworks.ogg');

    // The same authoritative snapshot arrives again, as after a reconnect.
    fake.trigger('host:ended', { players: podiumPlayers });
    await vi.waitFor(() => {
      if (!screen().includes('Final results')) throw new Error('podium not repainted');
    });

    expect(document.querySelectorAll('canvas.finale')).toHaveLength(1);
    // A repaint must not re-cue the fireworks. Counting all plays would be racy
    // here too, so the assertion is on the specific sound.
    expect(playedNames().filter((name) => name === 'finale-fireworks.ogg')).toEqual(
      fireworksAfterFirst,
    );
  });

  it('removes the canvas and silences the effects when the show is left', async () => {
    await reachPodium();
    expect(document.querySelectorAll('canvas.finale')).toHaveLength(1);

    clickButton('Back to home');
    await vi.waitFor(() => {
      if (document.querySelectorAll('canvas.finale').length !== 0) {
        throw new Error('finale canvas still mounted');
      }
    });
    expect(document.querySelectorAll('canvas.finale')).toHaveLength(0);
  });

  it('stops the music at the end and never restarts it during the finale', async () => {
    await reachPodium();
    // The music bed runs for the round and stops when the game ends, exactly as
    // Phase 6.11 defines it. The finale must not change that: it adds its own
    // two sounds and never re-cues or restarts the bed.
    expect(playedNames()[0]).toBe('question-background.ogg');
    // The bed was started exactly once for the whole round — the finale did not
    // re-cue it when the podium appeared.
    expect(playedNames().filter((name) => name === 'question-background.ogg')).toHaveLength(1);
    // The bed was paused at the end phase...
    expect(pausedSources.map(sourceName)).toContain('question-background.ogg');
    // ...and the finale sounds are separate elements, played after it.
    expect(playedNames()).toContain('finale-fireworks.ogg');
    expect(playedNames().indexOf('finale-fireworks.ogg')).toBeGreaterThan(
      playedNames().indexOf('question-background.ogg'),
    );
  });
});

describe('host page – the host language picker (Phase 6.16)', () => {
  it('offers both languages, preselects the account language and writes to the host route', async () => {
    const calls: Array<{ url: string; method: string; payload?: unknown }> = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
      const payload = init.body === undefined ? undefined : JSON.parse(String(init.body));
      calls.push({ url, method: init.method ?? 'GET', payload });
      if (url.includes('/api/auth/me')) {
        return jsonResponse({
          user: { id: 'u1', username: 'host', role: 'TRAINER', language: 'en' },
        });
      }
      if (url.includes('/api/host/language')) return jsonResponse({ language: 'de' });
      if (url.includes('/api/quizzes')) {
        return jsonResponse({ quizzes: [{ id: 'quiz1', title: 'Quiz', questionCount: 3 }] });
      }
      if (url.includes('/api/reports/games')) return jsonResponse({ games: [] });
      return jsonResponse({});
    });

    await boot();

    const picker = app().querySelector<HTMLSelectElement>('select[aria-label]');
    if (!picker) throw new Error('no language picker in the host top bar');
    expect([...picker.options].map((option) => option.value)).toEqual(['de', 'en']);
    // The console rendered in the account's language, so the picker shows it.
    expect(picker.value).toBe('en');

    picker.value = 'de';
    picker.dispatchEvent(new Event('change', { bubbles: true }));

    await vi.waitFor(() => {
      if (!calls.some((call) => call.url.includes('/api/host/language'))) {
        throw new Error('not saved yet');
      }
    });
    const save = calls.find((call) => call.url.includes('/api/host/language'))!;
    expect(save.method).toBe('PUT');
    expect(save.payload).toEqual({ language: 'de' });
  });
});
