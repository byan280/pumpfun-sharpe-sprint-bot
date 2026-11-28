// pumpfun-sharpe-sprint-bot: a paper-trading bot for the pump.fun replay harness.
//
// Protocol: the harness speaks NDJSON on stdin and reads NDJSON on stdout.
// It sends a `hello` message (replay config: starting cash, fees, slot time),
// then `batch` messages carrying trade events stamped with a `slot` number.
// The bot answers every batch with one `orders` message listing the orders it
// wants placed for that batch. An `end` message (or stdin EOF) closes the
// replay; the bot flattens every open position first.
//
// The bot is deterministic: the same input stream always yields the same
// orders. It uses no clock, no randomness, no network, and no files. It is
// paper trading only and never touches real funds.
//
// Strategy, from first principles, tuned for hourly Sharpe ratio (steady,
// controlled gains, not one lucky moonshot):
//   * Trend filter: short EMA above long EMA, price above the long EMA, and
//     the last move not an explosive vertical spike.
//   * Volatility targeting: position size scales inversely with the mint's
//     recent realised volatility, so calm mints get more capital and wild
//     mints get less. Every order is sized well above the 0.01 SOL minimum.
//   * Quick exits: take-profit, stop-loss, trailing stop, momentum reversal,
//     stale-mint exit, and a maximum holding time. Full exits only, so every
//     closed trade is one clean round trip on one mint.
//   * Diversification: at most 5 open positions, at most one position per
//     mint, a per-mint cooldown after an exit, and a preference for mints the
//     bot has not traded yet, so round trips spread across many mints.
//   * Drawdown guard: new entries stop at 40% drawdown from the equity peak
//     and resume only below 30%; at 45% the bot flattens everything and stops
//     trading for the rest of the replay, keeping drawdown under the 50% cap.

interface TradeEvent {
  mint: string;
  price: number;
  solAmount: number;
  slot: number;
}

interface BotConfig {
  startingCashSol: number;
  feeBps: number;
  maxPositions: number;
  minOrderSol: number;
  slotMs: number;
}

interface Position {
  mint: string;
  entryPrice: number;
  costSol: number;
  tokens: number;
  peakPrice: number;
  entryStep: number;
  entrySlot: number;
  lastSeenStep: number;
}

interface MintHistory {
  prices: number[];
  lastStep: number;
  lastSlot: number;
}

const DEFAULT_CONFIG: BotConfig = {
  startingCashSol: 10,
  feeBps: 100,
  maxPositions: 5,
  minOrderSol: 0.02,
  slotMs: 400,
};

const MAX_HISTORY = 40;
const MIN_OBSERVATIONS = 8;
const EMA_SHORT = 5;
const EMA_LONG = 20;
const ENTRY_EDGE = 1.003;
const MAX_LAST_JUMP = 0.25;
const MAX_ENTRY_VOL = 0.05;
const VOL_FLOOR = 0.003;
const TARGET_VOL = 0.01;
const RISK_FRACTION = 0.02;
const MAX_POSITION_FRACTION = 0.15;
const MAX_DEPLOYED_FRACTION = 0.8;
const TAKE_PROFIT = 1.06;
const STOP_LOSS = 0.97;
const TRAILING_DROP = 0.04;
const COOLDOWN_STEPS = 20;
const STALE_STEPS = 60;
const SOFT_HALT_DD = 0.4;
const RESUME_DD = 0.3;
const HARD_HALT_DD = 0.45;
const HOLD_MINUTES = 18;

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function clamp(value: number, low: number, high: number): number {
  if (value < low) return low;
  if (value > high) return high;
  return value;
}

function roundSol(value: number): number {
  return Math.round(value * 1000000) / 1000000;
}

function pickNumber(record: Record<string, unknown>, keys: string[]): number | null {
  for (const key of keys) {
    const value = record[key];
    if (isFiniteNumber(value)) return value;
    if (typeof value === "string" && value.trim() !== "") {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return null;
}

function pickMint(record: Record<string, unknown>): string | null {
  for (const key of ["mint", "mintAddress", "token", "tokenMint", "address", "ca"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return null;
}

// Unwrap one level of common event envelopes, then read the trade fields
// with tolerant spellings. Returns null for anything that is not a usable
// price observation; malformed events are skipped, never fatal.
function parseTrade(raw: unknown, fallbackSlot: number): TradeEvent | null {
  if (raw === null || typeof raw !== "object") return null;
  let record = raw as Record<string, unknown>;
  for (const wrapper of ["trade", "event", "data"]) {
    const inner = record[wrapper];
    if (inner !== null && typeof inner === "object" && !Array.isArray(inner)) {
      record = inner as Record<string, unknown>;
      break;
    }
  }
  const mint = pickMint(record);
  if (mint === null) return null;
  let price = pickNumber(record, ["price", "priceSol", "lastPrice", "tokenPrice", "markPrice"]);
  if (price === null) {
    const lamports = pickNumber(record, ["priceLamports", "price_lamports"]);
    if (lamports !== null) price = lamports / 1000000000;
  }
  if (price === null || price <= 0) return null;
  const solAmount = pickNumber(record, [
    "solAmount",
    "amountSol",
    "sol",
    "quoteAmount",
    "quoteSol",
    "amount",
    "size",
    "volumeSol",
  ]);
  const slot = pickNumber(record, ["slot", "slotNumber", "slot_number"]);
  return {
    mint,
    price,
    solAmount: solAmount !== null && solAmount > 0 ? solAmount : 1,
    slot: slot !== null ? Math.floor(slot) : fallbackSlot,
  };
}

function ema(values: number[], period: number): number {
  const k = 2 / (period + 1);
  let result = values[0];
  for (let i = 1; i < values.length; i++) {
    result = values[i] * k + result * (1 - k);
  }
  return result;
}

function logReturnVolatility(prices: number[]): number {
  if (prices.length < 3) return 0;
  const returns: number[] = [];
  const start = Math.max(1, prices.length - 20);
  for (let i = start; i < prices.length; i++) {
    const prev = prices[i - 1];
    const curr = prices[i];
    if (prev > 0 && curr > 0) returns.push(Math.log(curr / prev));
  }
  if (returns.length < 2) return 0;
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
  let squared = 0;
  for (const r of returns) squared += (r - mean) * (r - mean);
  return Math.sqrt(squared / (returns.length - 1));
}

interface Order {
  mint: string;
  side: "buy" | "sell";
  amountSol: number;
}

class SharpeBot {
  config: BotConfig;
  cash: number;
  positions: Map<string, Position>;
  histories: Map<string, MintHistory>;
  roundTrips: Map<string, number>;
  lastExitStep: Map<string, number>;
  equityPeak: number;
  halted: boolean;
  permanentlyHalted: boolean;
  step: number;
  lastSlot: number;

  constructor(config: BotConfig) {
    this.config = config;
    this.cash = config.startingCashSol;
    this.positions = new Map();
    this.histories = new Map();
    this.roundTrips = new Map();
    this.lastExitStep = new Map();
    this.equityPeak = config.startingCashSol;
    this.halted = false;
    this.permanentlyHalted = false;
    this.step = 0;
    this.lastSlot = 0;
  }

  feeFor(amountSol: number): number {
    return (amountSol * this.config.feeBps) / 10000;
  }

  equity(lastPrices: Map<string, number>): number {
    let total = this.cash;
    for (const position of this.positions.values()) {
      const price = lastPrices.get(position.mint);
      if (price !== undefined) total += position.tokens * price;
    }
    return total;
  }

  applyHello(message: Record<string, unknown>): void {
    const source = ((): Record<string, unknown> => {
      const nested = message["config"];
      if (nested !== null && typeof nested === "object" && !Array.isArray(nested)) {
        return nested as Record<string, unknown>;
      }
      return message;
    })();
    const cash = pickNumber(source, [
      "startingCashSol",
      "starting_cash_sol",
      "startingCash",
      "cash",
      "balance",
      "capital",
      "startingBalanceSol",
    ]);
    if (cash !== null && cash > 0) {
      this.config.startingCashSol = cash;
      this.cash = cash;
      this.equityPeak = cash;
    }
    let fee = pickNumber(source, ["feeBps", "fee_bps", "takerFeeBps", "taker_fee_bps"]);
    if (fee === null) {
      const fraction = pickNumber(source, ["fee", "feeRate", "takerFee"]);
      if (fraction !== null && fraction > 0 && fraction < 1) fee = fraction * 10000;
      else if (fraction !== null && fraction >= 1) fee = fraction;
    }
    if (fee !== null && fee >= 0 && fee <= 1000) this.config.feeBps = fee;
    const maxPositions = pickNumber(source, ["maxPositions", "max_positions", "maxOpenPositions"]);
    if (maxPositions !== null) {
      this.config.maxPositions = clamp(Math.floor(maxPositions), 1, 5);
    }
    const minTrip = pickNumber(source, ["minRoundTripSol", "min_round_trip_sol", "minTradeSol"]);
    if (minTrip !== null && minTrip > 0) {
      this.config.minOrderSol = Math.max(0.02, minTrip * 1.5);
    }
    const slotMs = pickNumber(source, ["slotMs", "slot_ms", "slotTimeMs"]);
    if (slotMs !== null && slotMs > 0) this.config.slotMs = slotMs;
  }

  observe(event: TradeEvent): void {
    let history = this.histories.get(event.mint);
    if (history === undefined) {
      history = { prices: [], lastStep: this.step, lastSlot: event.slot };
      this.histories.set(event.mint, history);
    }
    history.prices.push(event.price);
    if (history.prices.length > MAX_HISTORY) history.prices.splice(0, history.prices.length - MAX_HISTORY);
    history.lastStep = this.step;
    history.lastSlot = event.slot;
    const position = this.positions.get(event.mint);
    if (position !== undefined) {
      if (event.price > position.peakPrice) position.peakPrice = event.price;
      position.lastSeenStep = this.step;
    }
  }

  holdLimitSlots(): number {
    return Math.max(1, Math.round((HOLD_MINUTES * 60 * 1000) / this.config.slotMs));
  }

  // Decide exits first: a position leaves on take-profit, stop-loss, trailing
  // stop, momentum reversal, staleness, or the holding-time limit. Exits are
  // always for the full position, completing one round trip on that mint.
  planExits(lastPrices: Map<string, number>): Order[] {
    const orders: Order[] = [];
    const holdSlots = this.holdLimitSlots();
    for (const position of Array.from(this.positions.values())) {
      const price = lastPrices.get(position.mint);
      if (price === undefined) continue;
      const history = this.histories.get(position.mint);
      const prices = history !== undefined ? history.prices : [];
      let exit = false;
      if (price >= position.entryPrice * TAKE_PROFIT) exit = true;
      if (price <= position.entryPrice * STOP_LOSS) exit = true;
      if (price <= position.peakPrice * (1 - TRAILING_DROP)) exit = true;
      if (prices.length >= MIN_OBSERVATIONS) {
        const short = ema(prices.slice(-EMA_SHORT), EMA_SHORT);
        const long = ema(prices.slice(-EMA_LONG), EMA_LONG);
        if (short < long) exit = true;
      }
      if (this.step - position.lastSeenStep > STALE_STEPS) exit = true;
      if (position.entrySlot > 0 && this.lastSlot - position.entrySlot > holdSlots) exit = true;
      if (this.step - position.entryStep > holdSlots) exit = true;
      if (exit) {
        const proceeds = position.tokens * price;
        const net = proceeds - this.feeFor(proceeds);
        this.cash += net;
        this.positions.delete(position.mint);
        this.roundTrips.set(position.mint, (this.roundTrips.get(position.mint) ?? 0) + 1);
        this.lastExitStep.set(position.mint, this.step);
        orders.push({ mint: position.mint, side: "sell", amountSol: roundSol(proceeds) });
      }
    }
    return orders;
  }

  // Entry signal: calm uptrend only. The mint must have enough history, a
  // short EMA above the long EMA by a real edge, price above the long EMA,
  // moderate volatility, and no explosive last jump (no chasing spikes).
  entrySignal(history: MintHistory): { ok: boolean; strength: number; vol: number } {
    const prices = history.prices;
    if (prices.length < MIN_OBSERVATIONS) return { ok: false, strength: 0, vol: 0 };
    const short = ema(prices.slice(-EMA_SHORT), EMA_SHORT);
    const long = ema(prices.slice(-EMA_LONG), EMA_LONG);
    const last = prices[prices.length - 1];
    const prev = prices[prices.length - 2];
    const vol = logReturnVolatility(prices);
    if (!(short > long * ENTRY_EDGE)) return { ok: false, strength: 0, vol };
    if (!(last > long)) return { ok: false, strength: 0, vol };
    if (vol > MAX_ENTRY_VOL) return { ok: false, strength: 0, vol };
    if (prev > 0 && last / prev - 1 > MAX_LAST_JUMP) return { ok: false, strength: 0, vol };
    const fiveAgo = prices[Math.max(0, prices.length - 6)];
    if (!(last > fiveAgo)) return { ok: false, strength: 0, vol };
    const strength = short / long - 1;
    return { ok: true, strength, vol };
  }

  // Volatility-scaled size: risk a fixed equity fraction per unit of realised
  // volatility, clamped to the minimum order, the per-position cap, and the
  // cash actually available. Never sizes below the minimum round-trip size.
  sizeFor(equityValue: number, vol: number, availableCash: number): number {
    const scaledVol = Math.max(vol, VOL_FLOOR);
    let size = equityValue * RISK_FRACTION * (TARGET_VOL / scaledVol);
    size = Math.min(size, equityValue * MAX_POSITION_FRACTION);
    size = Math.min(size, availableCash);
    if (size < this.config.minOrderSol) return 0;
    return roundSol(size);
  }

  planEntries(lastPrices: Map<string, number>, equityValue: number): Order[] {
    const orders: Order[] = [];
    if (this.permanentlyHalted || this.halted) return orders;
    if (this.positions.size >= this.config.maxPositions) return orders;
    const deployedCap = equityValue * MAX_DEPLOYED_FRACTION;
    let deployed = 0;
    for (const position of this.positions.values()) {
      const price = lastPrices.get(position.mint);
      if (price !== undefined) deployed += position.tokens * price;
    }
    const candidates: Array<{ mint: string; strength: number; vol: number; price: number }> = [];
    for (const [mint, history] of this.histories) {
      if (this.positions.has(mint)) continue;
      if (history.lastStep !== this.step) continue;
      const lastExit = this.lastExitStep.get(mint);
      if (lastExit !== undefined && this.step - lastExit < COOLDOWN_STEPS) continue;
      const price = lastPrices.get(mint);
      if (price === undefined) continue;
      const signal = this.entrySignal(history);
      if (!signal.ok) continue;
      // Diversity is a scored constraint: until 20 distinct mints have
      // completed round trips, an untraded mint outranks any repeat trade
      // regardless of the signal gap; afterwards the bonus is only a nudge
      // and signal strength decides.
      const diversityBonus = this.roundTrips.size < 20 ? 1 : 0.01;
      const strength = signal.strength + (this.roundTrips.has(mint) ? 0 : diversityBonus);
      candidates.push({ mint, strength, vol: signal.vol, price });
    }
    candidates.sort((a, b) => b.strength - a.strength || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));
    for (const candidate of candidates) {
      if (this.positions.size >= this.config.maxPositions) break;
      if (deployed >= deployedCap) break;
      const availableCash = this.cash - this.feeFor(this.config.minOrderSol);
      const size = this.sizeFor(equityValue, candidate.vol, availableCash);
      if (size <= 0) continue;
      const cost = size + this.feeFor(size);
      if (cost > this.cash) continue;
      const tokens = size / candidate.price;
      this.cash -= cost;
      deployed += size;
      this.positions.set(candidate.mint, {
        mint: candidate.mint,
        entryPrice: candidate.price,
        costSol: size,
        tokens,
        peakPrice: candidate.price,
        entryStep: this.step,
        entrySlot: this.lastSlot,
        lastSeenStep: this.step,
      });
      orders.push({ mint: candidate.mint, side: "buy", amountSol: roundSol(size) });
    }
    return orders;
  }

  // One full decision pass for a batch: observe, refresh the drawdown guard,
  // exit first, then enter. Returns the orders for this batch.
  processBatch(events: TradeEvent[]): Order[] {
    this.step += 1;
    const lastPrices = new Map<string, number>();
    for (const event of events) {
      this.observe(event);
      lastPrices.set(event.mint, event.price);
      if (event.slot > this.lastSlot) this.lastSlot = event.slot;
    }
    for (const [mint, history] of this.histories) {
      if (!lastPrices.has(mint) && history.prices.length > 0) {
        lastPrices.set(mint, history.prices[history.prices.length - 1]);
      }
    }
    const equityValue = this.equity(lastPrices);
    if (equityValue > this.equityPeak) this.equityPeak = equityValue;
    const drawdown = this.equityPeak > 0 ? (this.equityPeak - equityValue) / this.equityPeak : 0;
    if (drawdown >= HARD_HALT_DD && this.positions.size > 0) {
      // Hard halt: flatten everything at last prices, then stop trading.
      const orders: Order[] = [];
      for (const position of Array.from(this.positions.values())) {
        const price = lastPrices.get(position.mint);
        if (price === undefined) continue;
        const proceeds = position.tokens * price;
        this.cash += proceeds - this.feeFor(proceeds);
        this.positions.delete(position.mint);
        this.roundTrips.set(position.mint, (this.roundTrips.get(position.mint) ?? 0) + 1);
        this.lastExitStep.set(position.mint, this.step);
        orders.push({ mint: position.mint, side: "sell", amountSol: roundSol(proceeds) });
      }
      this.permanentlyHalted = true;
      this.halted = true;
      return orders;
    }
    if (drawdown >= SOFT_HALT_DD) this.halted = true;
    else if (drawdown < RESUME_DD) this.halted = false;
    const exits = this.planExits(lastPrices);
    const equityAfterExits = this.equity(lastPrices);
    const entries = this.planEntries(lastPrices, equityAfterExits);
    return [...exits, ...entries];
  }

  // Closing flatten: sell every open position at its last known price.
  flattenOrders(): Order[] {
    const orders: Order[] = [];
    for (const position of Array.from(this.positions.values())) {
      const history = this.histories.get(position.mint);
      const price = history !== undefined && history.prices.length > 0
        ? history.prices[history.prices.length - 1]
        : position.entryPrice;
      const proceeds = position.tokens * price;
      this.cash += proceeds - this.feeFor(proceeds);
      this.positions.delete(position.mint);
      this.roundTrips.set(position.mint, (this.roundTrips.get(position.mint) ?? 0) + 1);
      orders.push({ mint: position.mint, side: "sell", amountSol: roundSol(proceeds) });
    }
    return orders;
  }
}

function emit(line: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify(line) + "\n");
}

// Extract the trade events carried by one batch message. Accepts the common
// envelope spellings and a bare array of events; anything else yields no
// events rather than an error.
function batchEvents(message: Record<string, unknown>, fallbackSlot: number): TradeEvent[] {
  const direct = parseTrade(message, fallbackSlot);
  if (direct !== null && message["mint"] !== undefined) return [direct];
  const containers = ["events", "trades", "data", "batch", "ticks"];
  for (const key of containers) {
    const value = message[key];
    if (Array.isArray(value)) {
      const events: TradeEvent[] = [];
      for (const raw of value) {
        const event = parseTrade(raw, fallbackSlot);
        if (event !== null) events.push(event);
      }
      return events;
    }
  }
  return [];
}

function messageType(raw: unknown): string | null {
  if (Array.isArray(raw)) return "batch";
  if (raw === null || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  for (const key of ["type", "kind", "msg", "event"]) {
    const value = record[key];
    if (typeof value === "string") return value.toLowerCase();
  }
  if (record["mint"] !== undefined && record["price"] !== undefined) return "batch";
  return null;
}

// Handle one input line. Returns false when the replay is over and the
// program should stop after flushing the closing flatten.
function handleLine(line: string, bot: SharpeBot): boolean {
  const trimmed = line.trim();
  if (trimmed === "") return true;
  let raw: unknown;
  try {
    raw = JSON.parse(trimmed);
  } catch {
    return true;
  }
  const kind = messageType(raw);
  if (kind === "hello") {
    if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
      bot.applyHello(raw as Record<string, unknown>);
    }
    emit({ type: "hello", role: "bot", name: "pumpfun-sharpe-sprint-bot", version: 1 });
    return true;
  }
  if (kind === "batch") {
    const record = (raw !== null && typeof raw === "object" && !Array.isArray(raw)
      ? raw
      : {}) as Record<string, unknown>;
    const slot = pickNumber(record, ["slot", "slotNumber", "slot_number"]);
    const events = Array.isArray(raw)
      ? raw.map((item) => parseTrade(item, bot.lastSlot)).filter((e): e is TradeEvent => e !== null)
      : batchEvents(record, bot.lastSlot);
    const orders = bot.processBatch(events);
    emit({ type: "orders", slot: slot !== null ? Math.floor(slot) : bot.lastSlot, orders });
    return true;
  }
  if (kind === "end" || kind === "done" || kind === "finish" || kind === "close") {
    const orders = bot.flattenOrders();
    if (orders.length > 0) emit({ type: "orders", slot: bot.lastSlot, orders });
    return false;
  }
  return true;
}

async function* readStdinLines(): AsyncGenerator<string> {
  let buffer = "";
  for await (const chunk of process.stdin) {
    buffer += chunk.toString("utf8");
    let idx = buffer.indexOf("\n");
    while (idx >= 0) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      yield line;
      idx = buffer.indexOf("\n");
    }
  }
  if (buffer.length > 0) yield buffer;
}

async function main(): Promise<void> {
  const bot = new SharpeBot({ ...DEFAULT_CONFIG });
  const fileArg = process.argv[2];
  try {
    if (fileArg !== undefined) {
      const { readFileSync, existsSync } = await import("node:fs");
      if (existsSync(fileArg)) {
        const text = readFileSync(fileArg, "utf8");
        for (const line of text.split("\n")) {
          if (!handleLine(line, bot)) return;
        }
        const orders = bot.flattenOrders();
        if (orders.length > 0) emit({ type: "orders", slot: bot.lastSlot, orders });
        return;
      }
    }
    for await (const line of readStdinLines()) {
      if (!handleLine(line, bot)) return;
    }
    const orders = bot.flattenOrders();
    if (orders.length > 0) emit({ type: "orders", slot: bot.lastSlot, orders });
  } catch (error) {
    // Never crash on replay data: flatten what can be flattened, then exit
    // cleanly so the run still completes.
    try {
      const orders = bot.flattenOrders();
      if (orders.length > 0) emit({ type: "orders", slot: bot.lastSlot, orders });
    } catch {
      // Nothing left to do; fall through to the clean exit.
    }
    process.stderr.write("pumpfun-sharpe-sprint-bot: " + String(error) + "\n");
  }
}

void main();