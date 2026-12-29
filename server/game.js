'use strict';

/**
 * Vegas Dice - core game engine (server-authoritative).
 * Faithful adaptation of the "Las Vegas" dice board game mechanics, plus one
 * house rule added on top (see "딜러 주사위" below):
 *  - 6 casinos numbered 1-6
 *  - Each casino starts with 1-3 cash bills (10k~90k)
 *  - Each player has 8 dice; each turn you roll all unplaced dice,
 *    pick one face value, and place ALL dice showing that value on
 *    the matching casino. Turn passes to the next player with dice left.
 *  - When every player is out of dice, casinos pay out: most dice at a
 *    casino wins the highest remaining bill there, 2nd most wins the
 *    next bill, etc. A tie at a dice-count cancels itself out (nobody
 *    in that tied group gets anything) WITHOUT using up a bill — the
 *    next single-highest count in line still gets the next bill.
 *  - Bills nobody could claim stay on the casino and roll over into the
 *    next round, and at the start of every round each casino is topped
 *    back up (drawing from the shared pile) until it holds at least
 *    50,000 in total.
 *  - Game is played over 4 rounds; highest total cash wins.
 *
 *  - 딜러 주사위 (house rule): of each player's 8 dice, 2 are permanently
 *    "dealer dice" — visually a different color, but otherwise ordinary
 *    dice that get rolled and chosen exactly like the other 6. The twist
 *    is in what happens when you place them: whichever of your rolled dice
 *    show the face value you chose all still leave your hand together, but
 *    any of them that are dealer dice don't count toward YOUR total at that
 *    casino — they're pooled into one shared "딜러" (the house) tally for
 *    that casino instead, combined with every other player's dealer dice
 *    placed there this round. The dealer competes for bills exactly like a
 *    phantom extra player: if the dealer's pooled count wins a casino's top
 *    bill outright, that money is simply removed from the game (nobody
 *    collects it); if the dealer ties a real player's count, both get
 *    nothing and the bill carries over, same as any other tie. Since every
 *    player's dealer dice feed the same pool, they're an obstacle everyone
 *    shares and nobody can fully avoid.
 */

const TOTAL_ROUNDS = 4;
const DICE_PER_PLAYER = 8;
const DEALER_DICE_PER_PLAYER = 2; // of the 8, this many are always "dealer" dice
const CASINO_COUNT = 6;
const DEALER_ID = '__dealer__'; // synthetic contender id for the pooled dealer dice, never a real player

// Official "Las Vegas" banknote deck: 54 bills total (6× 10k/40k/50k, 8× 20k/30k,
// 5× 60k/70k/80k/90k). The previous spec here only totaled 32 bills, so the
// shared deck ran dry well before round 4 — casinos are resupplied in number
// order every round, so whichever ones come last (5, 6) were the first to come
// up empty, and casino 4 would scrape by on whatever small bills were left.
const BILL_DECK_SPEC = [
  [10000, 6], [20000, 8], [30000, 8], [40000, 6], [50000, 6],
  [60000, 5], [70000, 5], [80000, 5], [90000, 5],
];

const PLAYER_COLORS = ['#e0454f', '#3f8efc', '#3fbf6f', '#f2b134', '#a568e0', '#ff8fb1'];
const DUMMY_COLORS = ['#8a8f98', '#5c6470', '#71808f'];

function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function buildBillDeck() {
  const deck = [];
  BILL_DECK_SPEC.forEach(([value, count]) => {
    for (let i = 0; i < count; i++) deck.push(value);
  });
  return shuffle(deck);
}

/** A fresh set of 8 dice for a player at the start of a round: plain objects
 * tracking identity (`id`) and whether this specific die is one of the 2
 * "dealer" dice — the first DEALER_DICE_PER_PLAYER ids, by convention. Which
 * physical die is marked dealer doesn't matter gameplay-wise (all d6 faces
 * are identical); only the count (2 of 8) and the fact that it's fixed for
 * the whole round matters. */
function buildPlayerDice() {
  return Array.from({ length: DICE_PER_PLAYER }, (_, i) => ({ id: i, isDealer: i < DEALER_DICE_PER_PLAYER }));
}

/** Tops a casino's bills up so its total is at least 50,000 (the official
 * resupply rule), drawing one bill at a time from the shared deck. Called both
 * for the initial round-1 setup and again at the start of every later round —
 * previously this only ever ran once at game creation, which is why every
 * casino except one that happened to carry money over stayed empty ("없음")
 * for the rest of the game. Casinos that already carried money over from a
 * previous round only get topped up by however much is still short of 50,000. */
function resupplyCasino(existingBills, deck) {
  const bills = existingBills.slice();
  let total = bills.reduce((a, b) => a + b, 0);
  while (total < 50000 && deck.length) {
    const bill = deck.pop();
    bills.push(bill);
    total += bill;
  }
  return bills;
}

class VegasGame {
  /**
   * @param {Array<{id:string, name:string, isDummy?:boolean}>} players 1-6 real players,
   *   optionally plus 1-3 "dummy" (bot) players for the 1/2/3-player balancing variant
   *   (always topped up to 4 total players).
   */
  constructor(players) {
    if (players.length < 2 || players.length > PLAYER_COLORS.length + DUMMY_COLORS.length) {
      throw new Error('플레이어는 2~6명이어야 합니다.');
    }
    // Kept for the whole game (not just round 1) so every later round can
    // keep drawing from the same shared pile when resupplying casinos.
    this.billDeck = buildBillDeck();
    this.casinos = Array.from({ length: CASINO_COUNT }, (_, i) => ({
      number: i + 1,
      bills: resupplyCasino([], this.billDeck),
    }));

    this.turnOrder = shuffle(players.map((p) => p.id));
    this.players = {};
    let realIdx = 0;
    let dummyIdx = 0;
    players.forEach((p) => {
      const isDummy = !!p.isDummy;
      const color = isDummy
        ? DUMMY_COLORS[dummyIdx++ % DUMMY_COLORS.length]
        : PLAYER_COLORS[realIdx++ % PLAYER_COLORS.length];
      const dice = buildPlayerDice();
      this.players[p.id] = {
        id: p.id,
        name: p.name,
        color,
        isDummy,
        autoPlay: false, // set true when a real player disconnects mid-game; the server then plays their turns for them
        money: 0,
        dice, // unplaced dice this round: [{id, isDealer}]
        diceRemaining: dice.length, // kept in sync with dice.length, for convenient/compat reads
        placed: {}, // casinoNumber -> count of this player's OWN (non-dealer) dice placed this round
      };
    });

    this.round = 1;
    this.currentTurnIndex = -1; // will advance to first valid player
    this.currentRoll = null; // array of die values rolled by current player, awaiting choice
    this.currentRollDice = null; // array of {id, value, isDealer}, same order as currentRoll
    this.dealerPlaced = {}; // casinoNumber -> pooled dealer-dice count this round (shared by all players)
    this.phase = 'awaiting_roll'; // 'awaiting_roll' | 'awaiting_choice' | 'round_end' | 'game_over'
    this.log = [];
    this.lastPayout = null; // set at round end: { round, casinos: [{number, awards:[{playerId,amount,dice,isDealer?}], ties:[{dice,playerIds}], carried:[amount]}] }
    this.winnerIds = null;

    this._advanceToNextActivePlayer(true);
  }

  _pushLog(message) {
    this.log.push({ t: Date.now(), message });
    if (this.log.length > 200) this.log.shift();
  }

  /** Human-readable name for a contender id, including the synthetic dealer pool. */
  _displayName(pid) {
    if (pid === DEALER_ID) return '딜러';
    return this.players[pid] ? this.players[pid].name : pid;
  }

  _activePlayerIds() {
    return this.turnOrder.filter((id) => this.players[id].dice.length > 0);
  }

  _advanceToNextActivePlayer(isFirstCall) {
    const active = this._activePlayerIds();
    if (active.length === 0) {
      this._endRound();
      return;
    }
    if (isFirstCall) {
      this.currentTurnIndex = this.turnOrder.indexOf(active[0]);
    } else {
      let idx = this.currentTurnIndex;
      for (let step = 0; step < this.turnOrder.length; step++) {
        idx = (idx + 1) % this.turnOrder.length;
        const pid = this.turnOrder[idx];
        if (this.players[pid].dice.length > 0) {
          this.currentTurnIndex = idx;
          break;
        }
      }
    }
    this.phase = 'awaiting_roll';
    this.currentRoll = null;
    this.currentRollDice = null;
  }

  /** True if this player's turns should be driven by the server automatically —
   * either an actual "더미" bot, or a real player who disconnected mid-game and
   * is now being played for so the game doesn't stall waiting on them. */
  isBotControlled(playerId) {
    const p = this.players[playerId];
    return !!(p && (p.isDummy || p.autoPlay));
  }

  /** Called when a real player's socket disconnects during an active game:
   * from now on the server plays their turns for them (see server.js), the
   * same way it already does for "더미" bots. There's no reconnect flow, so
   * this is permanent for the rest of the game once set. */
  setAutoPlay(playerId, enabled) {
    const p = this.players[playerId];
    if (!p || p.isDummy || p.autoPlay === !!enabled) return;
    p.autoPlay = !!enabled;
    if (enabled) {
      this._pushLog(`${p.name}님의 연결이 끊겨, 이후 턴은 봇이 대신 진행합니다. 🤖`);
    }
  }

  /** True while it's a bot-controlled player's turn to roll. The server drives
   * these turns on a short timer (see server.js) so every viewer sees the same
   * roll-tumble and dice-choice animation a human's turn would produce, instead
   * of the move resolving invisibly between broadcasts. */
  isDummyTurn() {
    return !!(
      this.phase === 'awaiting_roll' &&
      this.currentPlayerId &&
      this.isBotControlled(this.currentPlayerId)
    );
  }

  /** Picks (without applying) the dummy's move. Scores each available value by
   * the bill it would realistically win at that casino: it looks at how many
   * dice other players (and the pooled dealer) have already placed there this
   * round, estimates where the dummy would rank among them (ties cancel
   * completely), and weighs that against the casino's remaining bills
   * (sorted highest-first). Crucially it ranks itself by how many of ITS
   * matching dice are non-dealer — the dealer-colored ones among its own roll
   * never help it, they just feed the shared dealer pool — so it correctly
   * values a value where most of its matches are "real" dice over one where
   * most would be siphoned off to the house. */
  pickDummyValue() {
    const avail = this.availableValuesFromRoll();
    const myId = this.currentPlayerId;

    let bestValue = avail[0];
    let bestScore = -Infinity;

    avail.forEach((v) => {
      const matching = this.currentRollDice.filter((d) => d.value === v);
      const myNormalCount = matching.filter((d) => !d.isDealer).length;

      const casino = this.casinos[v - 1];
      const sortedBills = casino.bills.slice().sort((a, b) => b - a);

      // Dice other players, and the pooled dealer, have already committed to
      // this casino this round.
      const otherCounts = Object.values(this.players)
        .filter((p) => p.id !== myId)
        .map((p) => p.placed[v] || 0)
        .filter((c) => c > 0);
      const dealerAlready = this.dealerPlaced[v] || 0;
      if (dealerAlready > 0) otherCounts.push(dealerAlready);

      const tiedWithMe = myNormalCount > 0 && otherCounts.includes(myNormalCount);
      const rank = otherCounts.filter((c) => c > myNormalCount).length; // 0 = currently in the lead
      const projectedBill = (myNormalCount > 0 && !tiedWithMe) ? (sortedBills[rank] || 0) : 0;

      // Primary: the bill the dummy would realistically win here, counting
      // only its own (non-dealer) dice. Secondary: that same real dice count,
      // to prefer clearing more useful dice when payouts are close. Tiny
      // casino-number nudge only to break exact ties deterministically.
      const score = projectedBill * 10 + myNormalCount + v * 0.01;
      if (score > bestScore) {
        bestScore = score;
        bestValue = v;
      }
    });

    return bestValue;
  }

  get currentPlayerId() {
    if (this.currentTurnIndex < 0) return null;
    return this.turnOrder[this.currentTurnIndex];
  }

  rollDice(playerId) {
    if (this.phase === 'game_over') throw new Error('게임이 이미 종료되었습니다.');
    if (this.currentPlayerId !== playerId) throw new Error('당신의 차례가 아닙니다.');
    if (this.phase !== 'awaiting_roll') throw new Error('지금은 굴릴 수 없습니다.');
    const player = this.players[playerId];
    const rolledDice = player.dice.map((d) => ({
      id: d.id,
      isDealer: d.isDealer,
      value: 1 + Math.floor(Math.random() * 6),
    }));
    this.currentRollDice = rolledDice;
    this.currentRoll = rolledDice.map((d) => d.value);
    this.phase = 'awaiting_choice';
    const dealerVals = rolledDice.filter((d) => d.isDealer).map((d) => d.value);
    const dealerNote = dealerVals.length ? ` (딜러 주사위: ${dealerVals.join(', ')})` : '';
    this._pushLog(`${player.name}이(가) 주사위 ${rolledDice.length}개를 굴렸습니다: [${this.currentRoll.join(', ')}]${dealerNote}`);
    return this.currentRoll;
  }

  availableValuesFromRoll() {
    if (!this.currentRoll) return [];
    return [...new Set(this.currentRoll)].sort((a, b) => a - b);
  }

  chooseValue(playerId, value) {
    if (this.phase === 'game_over') throw new Error('게임이 이미 종료되었습니다.');
    if (this.currentPlayerId !== playerId) throw new Error('당신의 차례가 아닙니다.');
    if (this.phase !== 'awaiting_choice') throw new Error('먼저 주사위를 굴려야 합니다.');
    if (!this.currentRoll || !this.currentRoll.includes(value)) {
      throw new Error('굴린 결과에 없는 숫자입니다.');
    }
    const player = this.players[playerId];

    // Every die showing the chosen value leaves the player's hand together —
    // that part of the base rule is unchanged. But the dealer-colored ones
    // among them are diverted: they count toward the shared dealer pool for
    // this casino instead of the player's own total.
    const matching = this.currentRollDice.filter((d) => d.value === value);
    const matchedIds = new Set(matching.map((d) => d.id));
    const normalCount = matching.filter((d) => !d.isDealer).length;
    const dealerCount = matching.length - normalCount;

    if (normalCount > 0) {
      player.placed[value] = (player.placed[value] || 0) + normalCount;
    }
    if (dealerCount > 0) {
      this.dealerPlaced[value] = (this.dealerPlaced[value] || 0) + dealerCount;
    }

    player.dice = player.dice.filter((d) => !matchedIds.has(d.id));
    player.diceRemaining = player.dice.length;

    const dealerNote = dealerCount > 0
      ? ` (이 중 딜러 주사위 ${dealerCount}개는 딜러 몫으로 넘어갑니다 🎩)`
      : '';
    this._pushLog(`${player.name}이(가) ${value}번 카지노에 주사위 ${matching.length}개를 놓았습니다${dealerNote}. (남은 주사위 ${player.diceRemaining}개)`);

    this.currentRoll = null;
    this.currentRollDice = null;
    this._advanceToNextActivePlayer(false);
    return { casino: value, count: normalCount, dealerCount };
  }

  _endRound() {
    const results = [];
    this.casinos.forEach((casino) => {
      const contenders = Object.values(this.players)
        .map((p) => ({ playerId: p.id, count: p.placed[casino.number] || 0 }))
        .filter((c) => c.count > 0);

      // The pooled dealer dice compete here too, like a phantom extra player —
      // same ranking and tie rules, just never paid out to anyone (see below).
      const dealerCount = this.dealerPlaced[casino.number] || 0;
      if (dealerCount > 0) {
        contenders.push({ playerId: DEALER_ID, count: dealerCount });
      }

      const bills = casino.bills.slice().sort((a, b) => b - a);
      const entry = { number: casino.number, awards: [], ties: [], carried: [] };

      if (contenders.length === 0 || bills.length === 0) {
        entry.carried = bills;
        casino.bills = bills;
        results.push(entry);
        return;
      }

      const groups = new Map();
      contenders.forEach((c) => {
        if (!groups.has(c.count)) groups.set(c.count, []);
        groups.get(c.count).push(c.playerId);
      });

      // A tied dice-count cancels out entirely: those players just take their
      // dice back and get nothing. Crucially, a tie does NOT use up a bill —
      // the previous implementation destroyed one bill per tie, which quietly
      // shorted whoever was next in line and made payouts look "off". This
      // applies the same way whether the dealer is one of the tied parties
      // or not.
      const tiedCounts = [...groups.keys()].filter((c) => groups.get(c).length > 1).sort((a, b) => b - a);
      tiedCounts.forEach((count) => {
        const ids = groups.get(count);
        entry.ties.push({ dice: count, playerIds: ids });
        const names = ids.map((pid) => this._displayName(pid)).join(', ');
        this._pushLog(`${casino.number}번 카지노: ${names}이(가) 동점(주사위 ${count}개)으로 아무것도 받지 못했습니다.`);
      });

      // Only counts held by exactly one contender are ranked, most dice first,
      // and bills are handed out to them in that order.
      const rankedCounts = [...groups.keys()].filter((c) => groups.get(c).length === 1).sort((a, b) => b - a);

      let billIdx = 0;
      rankedCounts.forEach((count) => {
        if (billIdx >= bills.length) return;
        const pid = groups.get(count)[0];
        const bill = bills[billIdx];
        const isDealerWin = pid === DEALER_ID;
        if (isDealerWin) {
          // The house keeps it — this money is removed from the game
          // entirely, paid to no one. This is the "방해" (interference) the
          // dealer dice create: a bill that would otherwise reach a player
          // just vanishes.
          this._pushLog(`🎩 딜러가 ${casino.number}번 카지노에서 ${bill.toLocaleString()}원을 가져가며 소멸시켰습니다. (주사위 ${count}개)`);
        } else {
          this.players[pid].money += bill;
          this._pushLog(`${this.players[pid].name}이(가) ${casino.number}번 카지노에서 ${bill.toLocaleString()}원을 획득했습니다. (주사위 ${count}개)`);
        }
        entry.awards.push({ playerId: pid, amount: bill, dice: count, isDealer: isDealerWin });
        billIdx++;
      });

      entry.carried = bills.slice(billIdx);
      casino.bills = entry.carried;
      results.push(entry);
    });

    this.lastPayout = { round: this.round, casinos: results };
    this.phase = 'round_end';
    this.currentRoll = null;
    this.currentRollDice = null;

    if (this.round >= TOTAL_ROUNDS) {
      this._finishGame();
    }
  }

  /** Called by the room controller once clients have seen the round-end payout, to start next round. */
  startNextRound() {
    if (this.phase !== 'round_end') throw new Error('라운드가 끝난 상태가 아닙니다.');
    this.round += 1;
    Object.values(this.players).forEach((p) => {
      p.dice = buildPlayerDice();
      p.diceRemaining = p.dice.length;
      p.placed = {};
    });
    this.dealerPlaced = {};
    // Every casino gets topped back up to at least 50,000 won at the start of
    // each round, carrying over whatever money it already had. This used to
    // only happen once at game creation, leaving most casinos permanently
    // empty after round 1.
    this.casinos.forEach((casino) => {
      casino.bills = resupplyCasino(casino.bills, this.billDeck);
    });
    this._pushLog(`--- ${this.round}라운드 시작 (카지노 상금 보충 완료) ---`);
    this._advanceToNextActivePlayer(true);
  }

  _finishGame() {
    this.phase = 'game_over';
    const realPlayers = Object.values(this.players).filter((p) => !p.isDummy);
    let best = -Infinity;
    realPlayers.forEach((p) => { if (p.money > best) best = p.money; });
    this.winnerIds = realPlayers.filter((p) => p.money === best).map((p) => p.id);
    this._pushLog(`게임 종료! 최종 승자: ${this.winnerIds.map((id) => this.players[id].name).join(', ')}`);
  }

  getState() {
    return {
      round: this.round,
      totalRounds: TOTAL_ROUNDS,
      phase: this.phase,
      casinos: this.casinos.map((c) => ({
        number: c.number,
        bills: c.bills.slice().sort((a, b) => b - a),
        dealerCount: this.dealerPlaced[c.number] || 0,
      })),
      players: this.turnOrder.map((id) => {
        const p = this.players[id];
        return {
          id: p.id,
          name: p.name,
          color: p.color,
          isDummy: !!p.isDummy,
          autoPlay: !!p.autoPlay,
          money: p.money,
          diceRemaining: p.diceRemaining,
          dealerDiceRemaining: p.dice.filter((d) => d.isDealer).length,
          placed: p.placed,
        };
      }),
      currentPlayerId: this.currentPlayerId,
      currentRoll: this.currentRoll,
      currentRollDice: this.currentRollDice,
      availableValues: this.availableValuesFromRoll(),
      lastPayout: this.lastPayout,
      winnerIds: this.winnerIds,
      log: this.log.slice(-30),
    };
  }
}

module.exports = { VegasGame, TOTAL_ROUNDS, DICE_PER_PLAYER, DEALER_DICE_PER_PLAYER, CASINO_COUNT, DEALER_ID, PLAYER_COLORS };
