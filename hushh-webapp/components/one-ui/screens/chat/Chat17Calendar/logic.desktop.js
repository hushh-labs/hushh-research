import Screen from '../../../lib/Screen';
import { nameOf } from '../../../nav';

export default class Chat17CalendarDesktopLogic extends Screen {
  // What one screen hands on to the next: the name you gave your agent, words you have not sent yet, a chosen file. It is handed over at the press itself, and only the screen that this
  // press leads to takes it. So a board that is only looked at on the canvas keeps the picture it was drawn with, and every new round begins fresh
  one = (() => {
    const key = 'one-Desktop',
      me = 'Chat17Calendar',
      it = { bag: {}, came: false };
    it.get = (k) => (k in it.bag ? it.bag[k] : null);
    it.put = (k, v) => {
      it.bag[k] = String(v);
    };
    it.drop = (k) => {
      delete it.bag[k];
    };
    it.hand = (to) => {
      try {
        sessionStorage.setItem(key, JSON.stringify({ to, at: Date.now(), bag: it.bag }));
      } catch (x) {}
    };
    it.take = () => {
      try {
        const b = JSON.parse(sessionStorage.getItem(key));
        if (!b || b.to !== me || Math.abs(Date.now() - b.at) > 8000) return false;
        sessionStorage.removeItem(key);
        it.bag = b.bag;
        return (it.came = true);
      } catch (x) {
        return false;
      }
    };
    it.take();
    return it;
  })();
  state = { typed: false, used: false, ev: '', ml: '', more: false, cc: false, url: false, on: {} };
  keys = {
    bold: ['bold'],
    italic: ['italic'],
    under: ['underline'],
    head: ['formatBlock', 'h3'],
    bullets: ['insertUnorderedList'],
    numbers: ['insertOrderedList'],
    quote: ['formatBlock', 'blockquote'],
    left: ['justifyLeft'],
    center: ['justifyCenter'],
    alright: ['justifyRight'],
  };
  // in a low window the card comes first: the whole card if there is room for it, otherwise its end with the keys that decide. Then only the person moves the conversation
  card = (el) => {
    if (!el || this.seen) return;
    this.seen = true;
    const t = el.closest('.thread'),
      v = (k) => parseFloat(getComputedStyle(el).getPropertyValue(k)) || 0;
    if (!t) return;
    const a = t.getBoundingClientRect(),
      b = el.getBoundingClientRect(),
      top = a.top + v('--ft') * 0.7,
      end = a.bottom - v('--fb');
    if (b.height > end - top || b.bottom > end) t.scrollTop += b.bottom - end;
    else if (b.top < top) t.scrollTop += b.top - top;
  };
  box = (el) => {
    if (el) this.text = el;
  };
  urlBox = (el) => {
    if (el) this.url = el;
  };
  ccBox = (el) => {
    if (el) this.copy = el;
  };
  hold = (e) => e.preventDefault();
  // Undo comes up where a key was: the second click of a double click must not take back the first
  decide = (o) => (e) => {
    const c = e.currentTarget.closest('.card');
    this.at = Date.now();
    this.was = e.currentTarget;
    this.setState(o, () => {
      const u = [...c.querySelectorAll('.sw > .keys:not(.s0) .btn')].find((x) => getComputedStyle(x).visibility === 'visible');
      if (u) u.focus({ preventScroll: true });
    });
  };
  undo = (o) => () => {
    if (Date.now() - (this.at || 0) > 600)
      this.setState(o, () => {
        if (this.was) this.was.focus({ preventScroll: true });
      });
  };
  // what was pressed stays where it is under the finger; only what follows moves
  still(e, change, then) {
    const b = e.currentTarget,
      t = b.closest('.thread'),
      y = b.getBoundingClientRect().top;
    this.setState(change, () => {
      if (t) t.scrollTop += b.getBoundingClientRect().top - y;
      if (then) then();
    });
  }
  foldUsed = (e) => this.still(e, { used: !this.state.used });
  cc = (e) => this.still(e, { cc: true }, () => this.copy && this.copy.focus({ preventScroll: true }));
  // the two rows of format keys change places; whoever came by keyboard goes along
  more = (e) => {
    const paper = e.currentTarget.closest('.paper'),
      along = document.activeElement === e.currentTarget,
      more = !this.state.more;
    this.setState({ more }, () => {
      if (along) paper.querySelector(more ? '.rest .shut' : '.most').focus({ preventScroll: true });
    });
  };
  look = () => {
    const on = {},
      block = String(document.queryCommandValue('formatBlock')).toLowerCase();
    for (const k in this.keys) {
      const [c, v] = this.keys[k];
      on[k] = v ? block === v : document.queryCommandState(c);
    }
    this.setState({ on });
  };
  caret() {
    const s = window.getSelection(),
      t = this.text;
    if (this.kept) {
      s.removeAllRanges();
      s.addRange(this.kept);
      this.kept = null;
    }
    if (!t.contains(s.anchorNode)) {
      t.focus();
      s.selectAllChildren(t);
      s.collapseToEnd();
    }
    return s;
  }
  format(k) {
    if (!this.text) return;
    this.caret();
    const [c, v] = this.keys[k];
    document.execCommand(c, false, v ? (this.state.on[k] ? 'div' : v) : null);
    this.look();
  }
  link = () => {
    const s = window.getSelection(),
      open = !this.state.url;
    if (open && this.text && s.rangeCount && this.text.contains(s.anchorNode)) this.kept = s.getRangeAt(0).cloneRange();
    this.setState({ url: open }, () => {
      if (open && this.url) this.url.focus({ preventScroll: true });
      if (!open && this.text) this.caret();
    });
  };
  urlAdd = () => {
    const u = (this.url ? this.url.value : '').trim();
    if (!u) {
      this.link();
      return;
    }
    this.setState({ url: false });
    if (!this.text) return;
    if (this.caret().isCollapsed) document.execCommand('insertText', false, u);
    else document.execCommand('createLink', false, u);
    this.url.value = '';
  };
  urlKey = (e) => {
    if (e.target !== this.url || (e.key !== 'Enter' && e.key !== 'Escape')) return;
    e.preventDefault();
    if (e.key === 'Enter') this.urlAdd();
    else this.link();
  };
  bits = {
    you: '<p class="you older live"><span class="wd"></span><span class="acts youacts old" role="group" aria-label="Actions for your message"><button type="button" data-do="copy" aria-label="Copy"><svg class="ic" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"></rect> <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"></path></svg><svg class="ic ok" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"></path></svg><span class="tip" aria-hidden="true">Copy</span></button><button type="button" data-do="quote" aria-label="Reply" aria-pressed="false"><svg class="ic" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20 18v-2a4 4 0 0 0-4-4H4"></path> <path d="m9 17-5-5 5-5"></path></svg><span class="tip" aria-hidden="true">Reply</span></button><button type="button" data-do="trash" aria-label="Delete"><svg class="ic" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M10 11v6"></path> <path d="M14 11v6"></path> <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"></path> <path d="M3 6h18"></path> <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path></svg><span class="tip" aria-hidden="true">Delete</span></button></span></p>',
    old3: '<span class="acts youacts old" data-mine="" role="group" aria-label="Actions for your message"><button type="button" data-do="copy" aria-label="Copy"><svg class="ic" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"></rect> <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"></path></svg><svg class="ic ok" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"></path></svg><span class="tip" aria-hidden="true">Copy</span></button><button type="button" data-do="quote" aria-label="Reply" aria-pressed="false"><svg class="ic" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20 18v-2a4 4 0 0 0-4-4H4"></path> <path d="m9 17-5-5 5-5"></path></svg><span class="tip" aria-hidden="true">Reply</span></button><button type="button" data-do="trash" aria-label="Delete"><svg class="ic" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M10 11v6"></path> <path d="M14 11v6"></path> <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"></path> <path d="M3 6h18"></path> <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path></svg><span class="tip" aria-hidden="true">Delete</span></button></span>',
    old5: '<div class="acts old" data-mine="" role="group" aria-label="Actions for this answer"><button type="button" data-do="copy" aria-label="Copy"><svg class="ic" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"></rect> <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"></path></svg><svg class="ic ok" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"></path></svg><span class="tip" aria-hidden="true">Copy</span></button><button type="button" data-do="quote" aria-label="Reply" aria-pressed="false"><svg class="ic" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20 18v-2a4 4 0 0 0-4-4H4"></path> <path d="m9 17-5-5 5-5"></path></svg><span class="tip" aria-hidden="true">Reply</span></button><button type="button" data-do="up" aria-label="Good answer" aria-pressed="false"><svg class="ic" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88"></path> <path d="M7 10v12"></path></svg><span class="tip" aria-hidden="true">Good answer</span></button><button type="button" data-do="down" aria-label="Bad answer" aria-pressed="false"><svg class="ic" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18.12 10 14H4.17a2 2 0 0 1-1.92-2.56l2.33-8A2 2 0 0 1 6.5 2H20a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-2.76a2 2 0 0 0-1.79 1.11L12 22a3.13 3.13 0 0 1-3-3.88"></path> <path d="M17 14V2"></path></svg><span class="tip" aria-hidden="true">Bad answer</span></button><button type="button" data-do="trash" aria-label="Delete"><svg class="ic" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M10 11v6"></path> <path d="M14 11v6"></path> <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"></path> <path d="M3 6h18"></path> <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path></svg><span class="tip" aria-hidden="true">Delete</span></button></div>',
    six: '<div class="acts" role="group" aria-label="Actions for this answer"><button type="button" data-do="copy" aria-label="Copy"><svg class="ic" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"></rect> <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"></path></svg><svg class="ic ok" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"></path></svg><span class="tip" aria-hidden="true">Copy</span></button><button type="button" data-do="quote" aria-label="Reply" aria-pressed="false"><svg class="ic" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20 18v-2a4 4 0 0 0-4-4H4"></path> <path d="m9 17-5-5 5-5"></path></svg><span class="tip" aria-hidden="true">Reply</span></button><button type="button" data-do="up" aria-label="Good answer" aria-pressed="false"><svg class="ic" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88"></path> <path d="M7 10v12"></path></svg><span class="tip" aria-hidden="true">Good answer</span></button><button type="button" data-do="down" aria-label="Bad answer" aria-pressed="false"><svg class="ic" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18.12 10 14H4.17a2 2 0 0 1-1.92-2.56l2.33-8A2 2 0 0 1 6.5 2H20a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-2.76a2 2 0 0 0-1.79 1.11L12 22a3.13 3.13 0 0 1-3-3.88"></path> <path d="M17 14V2"></path></svg><span class="tip" aria-hidden="true">Bad answer</span></button><button type="button" data-do="again" aria-label="Try again"><svg class="ic" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"></path> <path d="M3 3v5h5"></path></svg><span class="tip" aria-hidden="true">Try again</span></button><button type="button" data-do="trash" aria-label="Delete"><svg class="ic" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M10 11v6"></path> <path d="M14 11v6"></path> <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"></path> <path d="M3 6h18"></path> <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path></svg><span class="tip" aria-hidden="true">Delete</span></button></div>',
    dots: '<div class="wait" role="status" aria-label="One is thinking"><i></i><i></i><i></i><span class="now"></span></div>',
    lost: '<p class="notsent"><svg class="i" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><path class="a" d="m15 9-6 6"></path><path class="a" d="m9 9 6 6"></path></svg><span>Not sent.</span><button type="button" class="plain">Try again</button></p>',
    reply:
      '<svg class="ic" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 18v-2a4 4 0 0 0-4-4H4"></path> <path d="m9 17-5-5 5-5"></path></svg>',
    file: '<svg class="ic" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z"></path> <path d="M14 2v5a1 1 0 0 0 1 1h5"></path> <path d="M10 9H8"></path> <path d="M16 13H8"></path> <path d="M16 17H8"></path></svg>',
    stopped:
      '<div class="wait"><button type="button" class="retry"><svg class="ic" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"></path> <path d="M3 3v5h5"></path></svg><span>Try again</span></button></div>',
  };
  // sample answers: the first one that fits your words
  answers = [
    {
      k: 'trip|travel|holiday|weekend|parents|garden|plan a|plan my',
      now: 'Putting three days together',
      html: '<p>Here is an easy plan for three days. No walk is longer than ten minutes.</p><h3>Friday</h3><ul><li>Train at 10:05 AM, two seats by the window.</li><li>Lunch by the river, a table in the shade.</li><li>The rose garden at 3 PM, with a bench every few steps.</li></ul><h3>Saturday</h3><ul><li>Breakfast at the hotel, as late as they like.</li><li>A boat to the old town. It leaves in front of the hotel.</li><li>Dinner at 7 PM, a small family place with soft music.</li></ul><h3>Sunday</h3><ul><li>The market in the morning, fruit and cheese to take home.</li><li>A taxi to the station at 1 PM.</li></ul><p>I can hold the train seats until tonight. Should I book them?</p>',
      long: true,
    },
    {
      k: 'lunch|dinner|food|eat|restaurant|coffee',
      now: 'Looking at your calendar',
      html: '<p>Friday looks good. You are free from 12&nbsp;to&nbsp;2&nbsp;PM.</p><p>Two places near your office:</p><ul><li><b>Green Table</b>, quiet, five minutes on foot.</li><li><b>Corner Kitchen</b>, quick, good soups.</li></ul><p>Which one should I book?</p>',
    },
    {
      k: 'calendar|event|meeting|today|tomorrow|remind|review|sync',
      now: 'Looking at your calendar',
      html: '<p>You have two things today:</p><ul><li><b>Design Sync</b> at 11:30 AM.</li><li><b>Project Review</b> at 1 PM.</li></ul><p>After 2 PM you are free.</p>',
    },
    {
      k: 'mail|email|write|tell|late|message',
      now: 'Finding the right words',
      html: '<p>I can send this:</p><p><b>I am ten minutes late. Please start without me.</b></p><p>Should I send it now?</p>',
    },
    {
      k: 'file|memory|pdf|document',
      now: 'Reading your file',
      html: '<p>It is a short note about you:</p><ul><li>You like short answers.</li><li>Your work day starts at 9&nbsp;AM.</li></ul><p>Should I change something in it?</p>',
    },
    { k: '\\bhi\\b|hello|\\bhey\\b|namaste', now: 'One moment', html: '<p>Hello Aarav. What can I do for you?</p>' },
    { k: 'thank|great|perfect|super', now: 'One moment', html: '<p>Happy to help. Tell me when you need something else.</p>' },
    {
      k: '.',
      now: 'Reading your question',
      html: '<p>I can do this for you:</p><ul><li>Set a reminder.</li><li>Write a message.</li><li>Find something in your files.</li></ul><p>What should I do first?</p>',
    },
  ];
  reply = (text) => this.answers.find((a) => new RegExp(a.k, 'i').test(text)) || this.answers[this.answers.length - 1];
  // ---- writing and sending: what goes up, how far, and when it stops.   el: one whole chat screen
  // There is one big movement, and you start it: you send. Your words leave the message box and go up to the top; the older talk goes up with them and under the header. Under your message
  // stands free room for the answer (.turn.newest in the styles). So the answer comes word by word and nothing moves while you read. If it needs more than the room, it goes on further down, behind
  // the message box, and "Jump to latest" shows the way. Whoever has scrolled back is never moved.
  live = (el) => {
    const $ = (s, x) => (x || el).querySelector(s),
      $$ = (s, x) => [...(x || el).querySelectorAll(s)],
      t = $('.thread'),
      col = $('.col', t),
      dock = $('.dock'),
      box = $('.box', dock),
      words = $('textarea', box),
      send = $('.send', box);
    const latest = $('.latest', dock),
      flash = $('.flash', dock),
      status = $('.bar > .sr', dock),
      run = $('.who .run'),
      air = $('.flights'),
      keys = $('.kbd'),
      calm = matchMedia('(prefers-reduced-motion: reduce)');
    const phone = el.offsetWidth < 600,
      T = this.bits,
      CURVE = 'cubic-bezier(.32,.72,0,1)',
      PACE = { send: 520, keys: 320, box: 170, down: 460 };
    const L = (this.L = { hold: null, free: false, run: null, fast: false, turn: 0, tall: t.clientHeight });
    const px = (k) => parseFloat(getComputedStyle(el).getPropertyValue(k)),
      quiet = () => L.fast || calm.matches,
      make = (html) => {
        const x = document.createElement('div');
        x.innerHTML = html.trim();
        return x.firstElementChild;
      };
    const wait = (ms) => (L.fast ? Promise.resolve() : new Promise((go) => setTimeout(go, ms)));

    // ---- places. Counted without any movement that still runs
    const at = (m, side) => {
        let n = 0;
        for (let x = m; x && x !== t; x = x.offsetParent) n += x[side];
        return n;
      },
      y = (m) => at(m, 'offsetTop') - t.scrollTop;
    const far = () => -t.scrollTop > 60;
    const last = () =>
      $$('.you, .says', col)
        .filter((x) => x.offsetHeight)
        .pop();
    const look = () => {
      const away = far();
      latest.classList.toggle('gone', !away);
      t.classList.toggle('low', away || flash.classList.contains('up'));
      if (!away) latest.classList.remove('fresh');
    };
    // hold: this message stays at the top while the answer under it grows. free: somebody reads further up. Otherwise the end stays in sight
    const over = (turn) => parseFloat(turn.style.getPropertyValue('--over')) || 0;
    const settle = () => {
      if (!L.free) t.scrollTop = L.hold && L.hold.isConnected ? Math.min(0, at(L.hold, 'offsetTop') + over(L.hold) - px('--ft') - 4) : 0;
      look();
    };
    const glide = (by, ms) => {
      if (Math.abs(by) > 0.5 && !quiet())
        col.animate([{ translate: '0 ' + Math.max(-t.clientHeight, Math.min(t.clientHeight, by)) + 'px' }, { translate: '0 0' }], {
          duration: ms,
          easing: CURVE,
          composite: 'add',
        });
    };
    // something comes, grows or goes: everything else moves by exactly that much, in one go
    const change = (fn, ms = 420) => {
      const m = last(),
        was = m ? y(m) : 0,
        all = t.scrollHeight;
      fn();
      if (L.free) t.scrollTop -= t.scrollHeight - all;
      else settle();
      if (m && m.isConnected && m.offsetHeight) glide(was - y(m), ms);
    };

    // ---- the message box grows with the words, up to five lines. Then the words go on inside it
    const pace = (ms) => el.style.setProperty('--mv', (quiet() ? 0 : ms) + 'ms');
    const fit = (ms = PACE.box) => {
      const now = words.offsetHeight,
        end = words.selectionStart === words.value.length;
      words.style.transition = 'none';
      words.style.height = 'auto';
      const to = Math.min(words.scrollHeight, parseFloat(getComputedStyle(words).maxHeight));
      words.style.height = now + 'px';
      words.offsetHeight;
      words.style.transition = '';
      if (to !== now) pace(ms);
      words.style.height = to + 'px';
      if (end) words.scrollTop = words.scrollHeight;
      if (L.caret) L.caret();
    };
    const write = (text) => {
      words.value = text;
      words.setSelectionRange(text.length, text.length);
      words.dispatchEvent(new Event('input', { bubbles: true }));
    };

    // ---- the keyboard of a phone. It comes from below and covers the glass bar. The message box stands on it, and the last message goes up with the box. The header stays
    const open = (on, ms = PACE.keys) => {
      if (!phone || !keys || on === 'kb' in el.dataset || (on && matchMedia('(pointer: coarse)').matches && !L.demo)) return;
      pace(ms);
      if (on) {
        if (!far()) {
          L.hold = null;
          L.free = false;
        }
        el.dataset.kb = '';
      } else delete el.dataset.kb;
    };
    const tap = (c) => {
      const k = keys && $('[data-k="' + CSS.escape(c) + '"]', keys);
      if (!k) return;
      k.classList.add('dn');
      clearTimeout(k.up);
      k.up = setTimeout(() => k.classList.remove('dn'), 110);
    };
    words.addEventListener('focus', () => {
      wake();
      open(true);
    });
    words.addEventListener('blur', () => {
      if (!L.demo) open(false);
    });
    [box, keys].forEach(
      (x) =>
        x &&
        x.addEventListener('mousedown', (e) => {
          if (e.target !== words) e.preventDefault();
        }),
    ); // a press on a key beside the words does not send the keyboard away
    if (keys) {
      keys.addEventListener('click', (e) => {
        const k = e.target.closest('[data-k]');
        if (!k) return;
        const c = k.dataset.k,
          a = words.selectionStart,
          b = words.selectionEnd;
        tap(c);
        if (c === 'back') words.setRangeText('', a === b ? Math.max(0, a - 1) : a, b, 'end');
        else if (c.length === 1 || c === 'space' || c === 'enter')
          words.setRangeText(c === 'enter' ? '\n' : c === 'space' ? ' ' : c, a, b, 'end');
        words.dispatchEvent(new Event('input', { bubbles: true }));
      });
      words.addEventListener('keydown', (e) => tap({ Backspace: 'back', Enter: 'enter', ' ': 'space' }[e.key] || e.key.toLowerCase()));
    }
    // from the first touch on nothing waits unseen any more (some screens hide a line that would stick out in half)
    const wake = () => {
      if (L.up) return;
      L.up = true;
      this.rest = () => {};
      t.classList.add('moved');
      $$('.out', t).forEach((x) => x.classList.remove('out'));
    };

    // ---- the keys under the newest message become keys of an older one: they come when you point at it, or tap it
    const retire = () =>
      $$('.acts:not(.old):not([data-away])', col).forEach((r) => {
        r.dataset.away = '';
        const m = r.previousElementSibling;
        if (!m || !m.matches('.you, .says') || m.matches('.older')) return;
        const o = make(m.matches('.you') ? T.old3 : T.old5),
          say = $('[data-do=quote]', r);
        if (say && say.dataset.say) $('[data-do=quote]', o).dataset.say = say.dataset.say;
        m.classList.add('older');
        m.dataset.kept = '';
        m.append(o);
      });
    const shown = (s) => {
      const x = $(s, box);
      return x && !x.hidden ? x : null;
    };
    const went = (sign, text) => {
      const n = make('<p class="went">' + sign + '<span></span></p>');
      n.lastElementChild.textContent = text;
      return n;
    };

    // ---- Send. The words themselves leave the box, turn into your message and go up to their place
    const go = () => {
      const text = words.value.trim(),
        file = shown('.with.file'),
        quote = shown('.with.quote');
      if ((!text && !file) || L.run) return false;
      wake();
      L.turn++;
      const E = el.getBoundingClientRect(),
        k = E.width / el.offsetWidth || 1,
        W = words.getBoundingClientRect(),
        from = { x: (W.left - E.left) / k, y: (W.top - E.top) / k - t.offsetTop, h: words.offsetHeight },
        pad = parseFloat(getComputedStyle(words).paddingTop);
      const m = last(),
        was = m ? y(m) : 0,
        turn = make('<div class="turn newest"></div>'),
        q = make(T.you);
      q.firstChild.textContent = text || 'What is in this file?';
      if (quote) turn.append(went(T.reply, $('.tx span', quote).textContent));
      if (file) turn.append(went(T.file, $('.tx b', file).textContent));
      turn.append(q);
      retire();
      $$('.turn.newest', col).forEach((x) => x.classList.remove('newest'));
      col.append(turn);
      L.hold = turn;
      L.free = L.head = false;
      turn.style.setProperty('--over', Math.max(0, q.offsetHeight - 4 * px('--tl') - 20) + 'px');
      settle(); // of a very long message the last lines stay in sight
      if (quote) {
        quote.hidden = true;
        $$('[data-do=quote][aria-pressed=true]').forEach((x) => x.setAttribute('aria-pressed', 'false'));
      }
      if (file) {
        file.hidden = true;
        this.one.drop('one-file');
      }
      words.value = '';
      words.dispatchEvent(new Event('input', { bubbles: true }));
      send.classList.remove('go');
      box.classList.remove('on');
      if (!quiet()) {
        box.classList.add('left');
        setTimeout(() => box.classList.remove('left'), 240);
      }
      pace(PACE.send);
      words.style.height = '';
      if (L.caret) L.caret();
      delete el.dataset.kb;
      if (phone) words.blur();
      if (m) glide(was - y(m), PACE.send);
      if (!quiet()) {
        const s = getComputedStyle(q),
          f = q.cloneNode(true),
          g = document.createElement('div'),
          to = { x: at(q, 'offsetLeft'), y: y(q) },
          tall = q.offsetHeight > from.h + 14,
          how = { duration: PACE.send, fill: 'both' };
        $$('.acts, .more', f).forEach((x) => x.remove());
        g.className = 'flight';
        g.style.cssText = `left:${to.x}px;top:${to.y}px;width:${Math.ceil(q.getBoundingClientRect().width / k + 0.1)}px`;
        g.append(f);
        air.append(g);
        q.style.visibility = 'hidden';
        const dx = from.x + 4 - to.x - parseFloat(s.paddingLeft),
          dy = tall ? from.y + from.h - q.offsetHeight - to.y : from.y + pad - to.y - parseFloat(s.paddingTop),
          done = () => {
            q.style.visibility = '';
            g.remove();
          };
        f.animate(
          [
            { backgroundColor: 'rgb(27 79 168/0)', color: '#1d1d1f' },
            { backgroundColor: 'rgb(27 79 168/.55)', color: '#1d1d1f', offset: 0.1 },
            { backgroundColor: 'rgb(27 79 168/.8)', color: '#fff8ee', offset: 0.11 },
            { backgroundColor: '#1b4fa8', color: '#fff8ee', offset: 0.2 },
            { backgroundColor: '#1b4fa8', color: '#fff8ee' },
          ],
          how,
        );
        f.animate([{ translate: dx + 'px 0' }, { translate: '0 0' }], { ...how, easing: 'cubic-bezier(.45,.05,.2,1)' });
        g.animate([{ translate: '0 ' + dy + 'px' }, { translate: '0 0' }], { ...how, easing: CURVE }).finished.then(done, done);
      }
      if (el.dataset.net === 'off') lost(turn, q);
      else answer(turn, q);
      return true;
    };

    // ---- it did not go out: your message stays, pale, and one key sends it again
    const lost = async (turn, q) => {
      q.classList.add('lost');
      await wait(PACE.send - 60);
      if (!turn.isConnected) return;
      const n = make(T.lost);
      turn.append(n);
      retry(turn, q, n);
    };
    const retry = (turn, q, n) =>
      $('button', n).addEventListener('click', () => {
        delete el.dataset.net;
        n.remove();
        q.classList.remove('lost');
        L.hold = turn;
        L.free = false;
        settle();
        answer(turn, q);
      });

    // ---- One answers: dots under your message, what it does now, then the words, one after the other
    const works = (on) => {
      dock.classList.toggle('works', on);
      const off = el.dataset.net === 'off',
        [a, b] = run.children;
      a.className = on ? 'busy' : off ? 'led none' : 'led';
      b.textContent = on ? 'Thinking' : off ? 'Offline' : 'Ready';
      status.textContent = on ? 'One is thinking' : '';
    };
    // the finished answer with its words unseen. A paragraph, a list line, a heading comes with its first word
    const veiled = (node, html) => {
      node.innerHTML = html;
      const out = [],
        walk = (n) =>
          [...n.childNodes].forEach((c) => {
            if (c.nodeType === 3) {
              if (!c.data.trim()) return;
              const f = document.createDocumentFragment();
              (c.data.match(/\s*\S+\s*/g) || []).forEach((w) => {
                const s = document.createElement('span');
                s.className = 'w';
                s.hidden = true;
                s.textContent = w;
                f.append(s);
                out.push(s);
              });
              c.replaceWith(f);
            } else if (c.nodeType === 1) {
              if (c.matches('p, ol, ul, li, h3')) c.hidden = true;
              walk(c);
            }
          });
      walk(node);
      return out;
    };
    const plain = (node) => {
      $$('span.w', node).forEach((s) => (s.hidden ? s.remove() : s.replaceWith(...s.childNodes)));
      $$('[hidden]', node).forEach((x) => x.remove());
      node.normalize();
      node.classList.remove('comes');
    };
    const under = (a, turn, q) => {
      // the six keys under a finished answer
      const r = make(T.six);
      a.after(r);
      r.addEventListener('click', (e) => {
        const k = e.target.closest('[data-do]');
        if (!k) return;
        if (k.dataset.do !== 'again') return this.v.acted({ target: e.target, currentTarget: r });
        if (L.run) return;
        a.remove();
        r.remove();
        L.hold = turn;
        L.free = false;
        settle();
        L.turn++;
        answer(turn, q);
      });
    };
    const stopped = (turn, q) => {
      const s = make(T.stopped);
      $('button', s).addEventListener('click', () => {
        s.remove();
        L.hold = turn;
        L.free = false;
        settle();
        answer(turn, q);
      });
      turn.append(s);
    };
    const begin = (turn, q, dots, a) => {
      const me = (L.run = { dots, a });
      me.stop = () => {
        L.run = null;
        works(false);
        if (me.a) {
          plain(me.a);
          if (me.a.textContent.trim()) under(me.a, turn, q);
          else {
            me.a.remove();
            stopped(turn, q);
          }
        } else {
          if (me.dots) me.dots.remove();
          stopped(turn, q);
        }
        settle();
      };
      works(true);
      return me;
    };
    const answer = async (turn, q) => {
      const me = begin(turn, q),
        gone = () => L.run !== me,
        say = L.next || this.reply(q.firstChild.textContent);
      L.next = null;
      const line = px('--tl'),
        ahead = (n) => (say.at === 'near' ? t.clientHeight - y(me.a) - me.a.offsetHeight > 4.5 * line : n < (say.at || 0)); // so much of the answer is there at once
      if (!say.at) {
        await wait(PACE.send - 160);
        if (gone()) return;
        me.dots = make(T.dots);
        turn.append(me.dots);
        await wait(700);
        if (gone()) return;
        me.dots.lastElementChild.textContent = say.now;
        await wait(say.long ? 1500 : 1000);
        if (gone()) return;
      }
      me.a = make('<div class="says comes"></div>');
      const list = veiled(me.a, say.html);
      if (me.dots) me.dots.replaceWith(me.a);
      else turn.append(me.a);
      for (const [n, s] of list.entries()) {
        const now = ahead(n);
        if (now) s.style.animation = 'none';
        change(() => {
          for (let x = s; x && x !== me.a; x = x.parentElement) x.hidden = false;
        });
        if (far()) latest.classList.add('fresh');
        if (!now) {
          await wait(/[.:?!]\s*$/.test(s.textContent) ? 130 : 44);
          if (gone()) return;
        }
      }
      plain(me.a);
      under(me.a, turn, q);
      L.run = null;
      works(false);
      settle();
      status.textContent = 'One has answered';
    };
    $$('.halt, .halt2', dock).forEach((x) =>
      x.addEventListener('click', () => {
        if (L.run) L.run.stop();
      }),
    );
    col.addEventListener('click', (e) => {
      const r = e.target.closest('.acts[data-mine]');
      if (r && e.target.closest('[data-do]')) this.v.acted({ target: e.target, currentTarget: r });
    });

    // everything as it was in the beginning
    const clear = () => {
      L.run = null;
      L.next = null;
      L.hold = null;
      L.free = false;
      $$('.turn', col).forEach((x) => x.remove());
      air.replaceChildren();
      $$('[data-kept]', col).forEach((m) => {
        delete m.dataset.kept;
        m.classList.remove('older');
        m.lastElementChild.remove();
      });
      $$('[data-away]', col).forEach((r) => delete r.dataset.away);
      write('');
      box.classList.remove('on');
      delete el.dataset.kb;
      works(false);
      t.scrollTop = 0;
      settle();
    };

    // ---- the way down, and who may move the talk
    const down = () => {
      const d = -t.scrollTop;
      L.free = L.head = false;
      L.hold = null;
      t.scrollTop = 0;
      glide(d, PACE.down);
      look();
    };
    const hand = () => {
      L.hand = performance.now();
      L.head = false;
      wake();
    };
    ['wheel', 'touchmove', 'pointerdown', 'keydown'].forEach((k) => t.addEventListener(k, hand, { passive: true }));
    t.addEventListener('pointerdown', (e) => {
      if (!e.target.closest('a, button')) {
        words.blur();
        if (!L.demo) open(false);
      }
    });
    t.addEventListener(
      'scroll',
      () => {
        const now = performance.now();
        if (now - (L.hand || -1e4) < 500) {
          L.hand = now;
          L.free = -t.scrollTop > 2;
          if (!L.free) L.hold = null;
        }
        look();
      },
      { passive: true },
    );
    new ResizeObserver(() => {
      const H = t.clientHeight,
        d = H - L.tall;
      L.tall = H;
      if (L.head) t.scrollTop = -t.scrollHeight;
      else if (L.free) {
        t.scrollTop = Math.min(0, t.scrollTop + d);
        look();
      } else settle();
    }).observe(t); // the box or the keyboard grows: whoever reads further up stays there
    new MutationObserver(() => {
      look();
      if (!L.free) settle();
    }).observe(flash, { attributes: true, attributeFilter: ['class'] });
    let staged = false;
    try {
      staged = !!window.frameElement.ownerDocument.querySelector('.ph-slot');
    } catch (e) {}
    if (!(staged && send.classList.contains('go'))) {
      send.removeAttribute('href');
      send.setAttribute('role', 'button');
      send.tabIndex = 0;
    } // the stage with the devices walks from screen to screen, link by link
    send.addEventListener(
      'click',
      (e) => {
        if (send.hasAttribute('href')) return;
        e.preventDefault();
        e.stopPropagation();
        go();
      },
      true,
    );
    send.addEventListener('keydown', (e) => {
      if (!send.hasAttribute('href') && (e.key === 'Enter' || e.key === ' ')) {
        e.preventDefault();
        e.stopPropagation();
        if (go()) words.focus({ preventScroll: true });
      }
    });
    if (!t.classList.contains('end')) {
      t.classList.add('end');
      L.head = L.free = true;
      t.scrollTop = -t.scrollHeight;
    } // this screen begins at its upper end and stays there until somebody touches it

    Object.assign(L, {
      el,
      t,
      col,
      words,
      box,
      dock,
      send,
      latest,
      open,
      write,
      fit,
      go,
      down,
      settle,
      wait,
      tap,
      wake,
      answer,
      begin,
      works,
      look,
      far,
      phone,
      retry,
      clear,
      px,
    });
    const now = $('.turn.newest', col);
    if (now) this.adopt(L, now); // a board that shows one moment: it goes on from there
    // the type may come a moment later than the page: until somebody touches it, everything is measured again
    const start = () => {
      if (L.up || L.demo) return;
      if (words.value) fit(0);
      settle();
    };
    start();
    [60, 300, 900, 2000].forEach((ms) => setTimeout(start, ms));
    if (document.fonts) {
      document.fonts.ready.then(start);
      document.fonts.addEventListener('loadingdone', start);
    }
    if (this.play) this.play(L);
  };
  // a board that shows one moment: it stands still until you touch it, then it goes on from there.   this.moment: the answer that belongs to it, and how much of it is there
  adopt = (L, turn) => {
    const { el } = L,
      $ = (s) => turn.querySelector(s),
      q = $('.you'),
      a = $('.says'),
      dots = $('.wait'),
      n = $('.notsent'),
      m = this.moment || {};
    turn.style.setProperty('--over', Math.max(0, q.offsetHeight - 4 * L.px('--tl') - 20) + 'px');
    if (!('kb' in el.dataset)) L.hold = turn;
    if (n) L.retry(turn, q, n);
    if (L.dock.classList.contains('works')) {
      L.begin(turn, q, dots, a);
      const on = (e) => {
        if (!e.isTrusted || e.target.closest('.halt, .halt2')) return;
        ['pointerdown', 'focusin', 'keydown'].forEach((k) => el.removeEventListener(k, on, true));
        if (!L.run) return;
        L.run = null;
        [a, dots].forEach((x) => x && x.remove());
        L.next = m;
        L.answer(turn, q);
      };
      ['pointerdown', 'focusin', 'keydown'].forEach((k) => el.addEventListener(k, on, true));
    }
    if (m.back) {
      L.hold = null;
      L.free = true;
      L.t.scrollTop = -m.back;
      L.look();
    }
  };
  renderVals() {
    const v = (this.v = this.vals0()),
      here = v.here;
    return {
      ...v,
      here: (x) => {
        here(x);
        if (x && !x.dataset.live) {
          x.dataset.live = '1';
          this.live(x);
        }
      },
      grow: () => {
        if (this.L) this.L.fit();
      },
      jump: () => this.L.down(),
    };
  }
  vals0() {
    const s = this.state,
      on = s.on,
      f = (k) => () => this.format(k);
    return {
      key: (e) => {
        if (e.key !== 'Enter' || e.shiftKey || e.target.tagName !== 'TEXTAREA' || (e.nativeEvent || e).isComposing) return;
        e.preventDefault();
        const a = e.currentTarget.querySelector('a.send');
        if (e.target.value.trim() && a && a.getClientRects().length) a.click();
      }, // when the screen comes: what the screen before left for it
      here: (el) => {
        if (!el || el.dataset.here) return;
        el.dataset.here = '1';
        const kin = el.querySelector('.over.right') ? 'right' : el.querySelector('[aria-label="Close the menu"]') ? 'plus' : '';
        if (kin && this.one.get('one-from') === kin) el.dataset.still = '1'; // one step inside an open sheet: it does not come in again
        this.one.drop('one-from');
        // the name you gave your agent: wherever his name is said, the new one is said
        const called = () => {
          const name = (this.one.get('one-name') || '').trim().slice(0, 16) || 'One',
            was = el.dataset.agent || 'One';
          if (name === was) return;
          el.dataset.agent = name;
          const call = (s) =>
            s.replace(new RegExp('(^|\\W)' + was.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?=\\W|$)(?! Files)', 'g'), (m, a) => a + name);
          el.querySelectorAll('.who .name').forEach((w) => {
            const d = w.querySelector('.draft');
            d.style.fontSize = '';
            d.textContent = name === 'One' ? 'ne' : name;
            w.classList.toggle('given', name !== 'One');
            w.classList.toggle('long', name !== 'One' && name.length > 9);
          });
          el.querySelectorAll('.top [aria-label], .dock [aria-label], .wait[aria-label], .over .who [aria-label]').forEach((x) => {
            x.setAttribute('aria-label', call(x.getAttribute('aria-label')));
          });
          el.querySelectorAll('.dock textarea').forEach((x) => {
            x.placeholder = 'Message ' + name;
          });
          el.querySelectorAll('.top .tip, .dock .tip, h1.sr').forEach((x) => {
            x.textContent = call(x.textContent);
          });
          el.querySelectorAll('.with.quote .tx b').forEach((x) => {
            if (x.textContent === 'Replying to ' + was) x.textContent = 'Replying to ' + name;
          });
          const fit = () =>
            el.querySelectorAll('.who .given.long').forEach((w) => {
              const d = w.querySelector('.draft'),
                keys = [...w.closest('.top, .ptop').querySelectorAll(':scope > .nib')].map((x) => x.getBoundingClientRect()),
                a = w.getBoundingClientRect(),
                mid = a.x + a.width / 2;
              const room = 2 * Math.min(...keys.map((k) => Math.min(Math.abs(k.left - mid), Math.abs(k.right - mid)))) - 12,
                rest = a.width - d.offsetWidth;
              if (a.width > room)
                d.style.fontSize = Math.max(14, (parseFloat(getComputedStyle(d).fontSize) * (room - rest)) / d.offsetWidth) + 'px';
            });
          document.fonts.ready.then(fit);
          const tab = el.querySelector('.tabs .sel span:last-child');
          if (tab) tab.textContent = name.length < (el.offsetWidth < 600 ? 7 : 10) ? name : 'One';
        };
        // words you have typed but not sent stay in the message box when a menu or a panel opens, and when the answer comes. A new chat begins without them
        const wrote = () => {
          const x = el.querySelector('.dock textarea');
          if (el.querySelector('.hello')) this.one.drop('one-words');
          const words = this.one.get('one-words') || '';
          if (!x || x.value === words) return;
          setTimeout(() => {
            x.value = words;
            x.dispatchEvent(new Event('input', { bubbles: true }));
            if (words) x.setSelectionRange(words.length, words.length);
          }, 0);
        };
        if (this.one.came) {
          called();
          wrote();
        }
        window.addEventListener('one-back', () => {
          if (!this.one.take()) return;
          called();
          wrote();
          if (this.back) this.back();
        }); // the stage with the devices kept this screen as it was left, and brings it back
        const t = el.querySelector(':scope > .thread'),
          j = el.querySelector('.dock > .latest'),
          f = el.querySelector('.flash');
        if (t && j && !this.live) {
          // "Jump to latest" is there only while the end is out of sight
          const back = t.classList.contains('end'),
            far = () => (back ? -t.scrollTop : t.scrollHeight - t.clientHeight - t.scrollTop) > 60;
          let away = null;
          const show = () => {
            j.classList.toggle('gone', !away);
            t.classList.toggle('low', away || f.classList.contains('up'));
          };
          t.addEventListener(
            'scroll',
            () => {
              away = far();
              show();
            },
            { passive: true },
          );
          new ResizeObserver(() => {
            if (away === null) away = far();
            else if (!away) t.scrollTop = back ? 0 : t.scrollHeight;
            show();
          }).observe(t); // the message box grows: whoever was at the end stays there
        }
        const over = [...el.querySelectorAll('.over')].pop(); // an open sheet takes the focus, so that Escape closes it. Only when a press led here, not while the board lies on the canvas
        if (over && this.one.came) over.focus({ preventScroll: true });
      },
      leave: (e) => {
        const a = e.target.closest('a[href]');
        if (!a) return;
        const el = e.currentTarget,
          x = el.querySelector('.dock textarea'),
          other = a.closest('.over.left') && nameOf(a.getAttribute('href')) !== 'Chat12Actions';
        if (x && x.value.trim() && !a.matches('.send') && !other) this.one.put('one-words', x.value);
        else this.one.drop('one-words');
        const kin = el.querySelector('.over.right') ? 'right' : el.querySelector('[aria-label="Close the menu"]') ? 'plus' : '';
        if (kin) this.one.put('one-from', kin);
        else this.one.drop('one-from');
        const to = nameOf(a.getAttribute('href'));
        if (to) this.one.hand(to);
      },
      grow: (e) => {
        const a = e.target;
        if (a.tagName !== 'TEXTAREA') return;
        a.style.height = 'auto';
        a.style.height = Math.min(a.scrollHeight, parseFloat(getComputedStyle(a).maxHeight)) + 'px';
      },
      talk: (e) => {
        if (Date.now() - (this.at || 0) < 600) return; // the second click of a double click on Stop
        const d = e.currentTarget.closest('.dock'),
          on = d.classList.toggle('hear'),
          v = e.currentTarget;
        d.querySelector('.bar [role=status]').textContent = on ? 'Listening' : '';
        const say = on ? 'Stop listening' : 'Talk to ' + ((d.closest('.app') || d).dataset.agent || 'One'),
          w = v.querySelector('.tip');
        v.setAttribute('aria-label', say);
        if (w) w.textContent = say;
        const words = d.querySelector('textarea');
        if (!on && words && e.detail) words.focus({ preventScroll: true });
      },
      // a tab whose page is not drawn yet: the drop flows to it, stays for a moment, and flows back to One
      glide: (e) => {
        const a = e.target.closest('a');
        if (!a || a.classList.contains('sel')) return;
        e.preventDefault();
        const nav = e.currentTarget,
          d = nav.querySelector('.drop'),
          N = nav.getBoundingClientRect(),
          A = a.getBoundingClientRect(),
          D = d.getBoundingClientRect(),
          k = N.width / nav.offsetWidth || 1; // k: the board may be shown smaller
        const words = a.lastElementChild.getBoundingClientRect(),
          sign = a.firstElementChild.getBoundingClientRect(),
          pad = parseFloat(getComputedStyle(d).top),
          tall = d.offsetHeight;
        const wide = Math.max(
            tall + 2,
            (Math.max(words.right, sign.right) - Math.min(words.left, sign.left)) / k + (sign.bottom <= words.top + 2 ? 14 : 56),
          ),
          mid = (A.left + A.width / 2 - N.left) / k;
        const l = Math.max(pad, Math.min(nav.offsetWidth - pad - wide, mid - wide / 2));
        const at = (to, left, right) => {
          nav.querySelectorAll('.at').forEach((x) => x.classList.remove('at'));
          nav.classList.toggle('away', !!to);
          if (to) to.classList.add('at');
          d.classList.toggle('left', left);
          right === null
            ? (d.style.removeProperty('--l'), d.style.removeProperty('--r'))
            : (d.style.setProperty('--l', right[0] + 'px'), d.style.setProperty('--r', right[1] + 'px'));
        };
        at(a, A.left < D.left, [l, nav.offsetWidth - l - wide]);
        clearTimeout(nav.timer);
        nav.timer = setTimeout(() => at(null, true, null), 1300);
      },
      jump: (e) => {
        const t = e.currentTarget.closest('.app').querySelector('.thread');
        t.scrollTo({
          top: t.classList.contains('end') ? 0 : t.scrollHeight,
          behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
        });
      },
      // a tap on a message further up brings its keys, another tap puts them away
      tap: (e) => {
        if (e.target.closest('a, button:not(.more)')) return;
        const m = e.target.closest('.older'),
          open = m && !m.classList.contains('open');
        const show = (x, on) => {
          const more = x.querySelector('.more');
          x.classList.toggle('open', on);
          x.classList.toggle('long', x.matches('.you') && x.offsetLeft < 114); // no room for them beside a long question: then over it
          if (more) more.setAttribute('aria-expanded', String(on));
          if (on) x.querySelector('.old').scrollIntoView({ block: 'nearest' });
        };
        e.currentTarget.querySelectorAll('.older.open').forEach((x) => show(x, false));
        if (open) show(m, true);
      },
      acted: (e) => {
        const k = e.target.closest('[data-do]');
        if (!k) return;
        const what = k.dataset.do,
          app = k.closest('.app'),
          row = k.closest('.acts'),
          flash = app.querySelector('.flash'),
          list = app.querySelector('.thread'),
          tip = k.querySelector('.tip'),
          calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
        const message = row && (row.closest('.older') || row.previousElementSibling);
        const close = () => {
          if (flash.querySelector(':focus-visible')) {
            const last = [...app.querySelectorAll('.thread .acts button')].filter((x) => x.getClientRects().length).pop();
            if (last) last.focus({ preventScroll: true });
          }
          flash.classList.remove('up');
          if (list) list.dispatchEvent(new Event('scroll'));
        };
        if (what === 'file') this.one.put('one-file', k.dataset.file);
        if (what === 'quote' || what === 'unquote') {
          // Reply: the message stands in the message box, over the text line
          const q = app.querySelector('.with.quote'),
            box = q.closest('.box'),
            was = app.querySelector('.acts [data-do=quote][aria-pressed=true]'),
            on = what === 'quote' && was !== k;
          if (was) {
            was.setAttribute('aria-pressed', 'false');
          }
          if (on) {
            const own = row.classList.contains('youacts'),
              b = q.querySelector('.tx b'),
              first = message.querySelector('.sw > .s0, p, h3') || message;
            k.setAttribute('aria-pressed', 'true');
            if (own) {
              q.dataset.name = q.dataset.name || b.textContent;
              b.textContent = 'Replying to yourself';
            } else if (q.dataset.name) b.textContent = q.dataset.name;
            q.querySelector('.tx span').textContent =
              k.dataset.say ||
              (own ? message.firstChild.textContent : first.textContent)
                .trim()
                .split(/\s+/)
                .reduce((s, w) => (s.length + w.length < 34 ? s + ' ' + w : s + '\u0000'), '')
                .split('\u0000')[0]
                .trim();
            box.querySelector('textarea').focus({ preventScroll: true });
          }
          q.hidden = !on;
          box.classList.toggle('on', on);
        }
        if (what === 'mine' || what === 'reply') this.one.put('one-reply', what);
        if (what === 'up' || what === 'down') {
          const on = k.getAttribute('aria-pressed') !== 'true';
          row.querySelectorAll('[aria-pressed]').forEach((x) => x.setAttribute('aria-pressed', String(on && x === k)));
        }
        if (what === 'copy' && message) {
          const part = message.querySelector('[data-copy]'),
            is = message.querySelector('.is1, .is2, .is3'),
            now = is ? is.className.match(/is([123])/)[1] : 0;
          const from = (part || message).cloneNode(true);
          from
            .querySelectorAll('.acts, .more, .keys, .sr, .tip, [hidden], [aria-hidden=true], .sw > :not(.s' + now + ')')
            .forEach((x) => x.remove());
          from.querySelectorAll('p, li, tr, h3, b.big').forEach((x) => x.append('\n'));
          try {
            navigator.clipboard.writeText(from.textContent.replace(/\s*\n\s*/g, '\n').trim()).catch(() => {});
          } catch (x) {}
          const say = (word, on) => {
            k.classList.toggle('copied', on);
            k.setAttribute('aria-label', word);
            if (tip) tip.textContent = word;
          };
          say('Copied', true);
          setTimeout(() => say('Copy', false), 1600);
        }
        if (what === 'again' && !k.href && message && !calm) {
          k.querySelector('.ic').animate([{ rotate: '0deg' }, { rotate: '-360deg' }], { duration: 700, easing: 'cubic-bezier(.4,0,.2,1)' });
          message.animate([{ opacity: 1 }, { opacity: 0.12, offset: 0.16 }, { opacity: 0.12, offset: 0.7 }, { opacity: 1 }], 1500);
        }
        if (what === 'trash' && message) {
          const over = message.previousElementSibling,
            gone = [message, row];
          if (message.matches('.says') && over && over.matches('.steps, .trace')) gone.push(over);
          app.querySelectorAll('.last-bin').forEach((x) => x.classList.remove('last-bin'));
          gone.forEach((x) => x.classList.add('bin', 'last-bin'));
          flash.firstElementChild.textContent = message.matches('.you') ? 'Message deleted' : 'Answer deleted';
          flash.classList.add('up');
          if (list) list.classList.add('low');
          clearTimeout(flash.timer);
          flash.timer = setTimeout(close, 6000);
          flash.lastElementChild.focus({ preventScroll: true });
        }
        if (what === 'undo') {
          clearTimeout(flash.timer);
          const back = [...app.querySelectorAll('.last-bin')];
          back.forEach((x) => x.classList.remove('bin', 'last-bin'));
          const key = back.map((x) => x.querySelector('[data-do=trash]')).find(Boolean);
          if (key) key.focus({ preventScroll: true });
          close();
        }
        const card = k.closest('.evs'),
          at = Date.now(); // Undo comes up where a key was: the second click of a double click must not take back the first
        if (card && /^ev/.test(what) && (what !== 'ev0' || at - (card.at || 0) > 600)) {
          card.at = at;
          card.classList.remove('is1', 'is2');
          if (what !== 'ev0') card.classList.add(what.replace('ev', 'is'));
          const next = card.querySelector(
            what === 'ev0' ? '.s0 [data-do=' + (card.was || 'ev1') + ']' : '.' + what.replace('ev', 's') + ' [data-do=ev0]',
          );
          card.was = what;
          if (next) next.focus({ preventScroll: true });
        }
      },
      mood: [s.typed && 'yes', s.more && 'mlmore', s.cc && 'mlcc', s.url && 'mlurl'].filter(Boolean).join(' '),
      type: (e) => {
        const t = e.target.value.trim() !== '';
        if (t !== this.state.typed) this.setState({ typed: t });
      },
      usedOpen: s.used,
      usedIs: s.used ? 'true' : 'false',
      usedCls: s.used ? 'open' : '',
      foldUsed: this.foldUsed,
      ev: s.ev,
      evAdd: this.decide({ ev: 'is1' }),
      evNo: this.decide({ ev: 'is2' }),
      evBack: this.undo({ ev: '' }),
      ml: s.ml,
      mlSave: this.decide({ ml: 'is1', url: false }),
      mlSend: this.decide({ ml: 'is2', url: false }),
      mlNo: this.decide({ ml: 'is3', url: false }),
      mlBack: this.undo({ ml: '' }),
      shut: s.ml ? '' : undefined,
      moreOn: s.more,
      more: this.more,
      ccOn: s.cc,
      cc: this.cc,
      ccBox: this.ccBox,
      card: this.card,
      box: this.box,
      hold: this.hold,
      look: this.look,
      link: this.link,
      linkOn: s.url,
      urlBox: this.urlBox,
      urlAdd: this.urlAdd,
      urlKey: this.urlKey,
      bold: f('bold'),
      italic: f('italic'),
      under: f('under'),
      head: f('head'),
      bullets: f('bullets'),
      numbers: f('numbers'),
      quote: f('quote'),
      left: f('left'),
      center: f('center'),
      alright: f('alright'),
      boldOn: !!on.bold,
      italicOn: !!on.italic,
      underOn: !!on.under,
      headOn: !!on.head,
      bulletsOn: !!on.bullets,
      numbersOn: !!on.numbers,
      quoteOn: !!on.quote,
      leftOn: !!on.left,
      centerOn: !!on.center,
      alrightOn: !!on.alright,
    };
  }
}
