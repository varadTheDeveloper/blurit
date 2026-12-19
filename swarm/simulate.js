// Attacks the timing design and prints how often the attacker wins.
//
// The attacker here is strong: it knows every parameter and the exact time of
// every packet each visitor sent, and it uses the best possible guess (Bayes).
// A model is evidence about timing only. It says nothing about software bugs,
// writing style, Sybil operators or a compromised computer.
const MEAN = 20;      // seconds between a visitor's packets
const HOP = 30;       // mean seconds of delay at each hop
const TRIALS = Number(process.argv[2] ?? 2000);

let seed = 20261219;
function rnd() {      // mulberry32: repeatable, for simulation only
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
}
const exp = mean => -mean * Math.log(1 - rnd());

// density(gap) is the likelihood of the delay the attacker cannot see.
function attack(users, hiddenHops, density) {
  let wins = 0;
  let bits = 0;
  for (let t = 0; t < TRIALS; t++) {
    // The real packet leaves at time 0. The attacker observes its arrival.
    let arrival = 0;
    for (let h = 0; h < hiddenHops; h++) arrival += exp(HOP);
    const scores = new Float64Array(users);
    for (let u = 0; u < users; u++) {
      // User 0 sent it. Poisson traffic around it is unaffected by the post.
      if (u === 0) scores[u] += density(arrival);
      for (let at = arrival - exp(MEAN); at > arrival - HOP * 25; at -= exp(MEAN))
        scores[u] += density(arrival - at);
    }
    const sum = scores.reduce((a, b) => a + b, 0);
    let best = 0;
    let entropy = 0;
    for (let u = 0; u < users; u++) {
      if (scores[u] > scores[best]) best = u;
      const p = scores[u] / sum;
      if (p > 0) entropy -= p * Math.log2(p);
    }
    if (best === 0) wins++;
    bits += entropy;
  }
  return { guess: wins / TRIALS, set: 2 ** (bits / TRIALS) };
}

const one = gap => Math.exp(-gap / HOP);                    // one honest hop
const three = gap => gap * gap * Math.exp(-gap / HOP);      // three honest hops
const percent = n => (n * 100).toFixed(n < 0.1 ? 1 : 0).padStart(5) + '%';

console.log(`Correct guesses out of ${TRIALS} trials. "Suspects" is the effective number of equally likely senders.\n`);
console.log('visitors online | first and last operator collude | internet provider watches everyone');
for (const users of [1, 2, 10, 50, 200, 1000]) {
  const a = attack(users, 1, one);
  const b = attack(users, 3, three);
  console.log(`${String(users).padStart(15)} | ${percent(a.guess)}  ${a.set.toFixed(1).padStart(6)} suspects`.padEnd(49) +
    ` | ${percent(b.guess)}  ${b.set.toFixed(1).padStart(6)} suspects`);
}

console.log('\nChance that both ends of a random route are hostile, by share of hostile operators');
for (const f of [0.1, 0.2, 0.3, 0.5]) console.log(`${percent(f)} hostile -> ${percent(f * f)} of routes`);

console.log('\nLong-term attack: 1000 regular visitors, each online 30% of the time. The attacker sees who is');
console.log('online and knows that several posts share an author, for example by writing style.');
for (const posts of [1, 2, 4, 6, 8]) {
  let wins = 0;
  for (let t = 0; t < TRIALS; t++) {
    let left = 1;
    for (let u = 1; u < 1000; u++) {
      let always = true;
      for (let p = 0; p < posts && always; p++) always = rnd() < 0.3;
      if (always) left++;
    }
    wins += 1 / left;
  }
  console.log(`${String(posts).padStart(3)} linked posts -> ${percent(wins / TRIALS)} identified`);
}
