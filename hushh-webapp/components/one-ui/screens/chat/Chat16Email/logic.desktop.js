import Screen from '../../../lib/Screen';
import { nameOf } from '../../../nav';

export default class Chat16EmailDesktopLogic extends Screen {
  // What one screen hands on to the next: the name you gave your agent, words you have not sent yet, a chosen file. It is handed over at the press itself, and only the screen that this
  // press leads to takes it. So a board that is only looked at on the canvas keeps the picture it was drawn with, and every new round begins fresh
  one = (() => {
    const key = 'one-Desktop',
      me = 'Chat16Email',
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
  renderVals() {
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
        if (t && j) {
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
