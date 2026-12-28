// Навигация, появление блоков, табы, часы, копирование, дождь в hero и айфон.
(() => {
  const cfg = window.FOLZY || {};
  const TZ = cfg.timezone || 'Europe/Moscow';
  const TZ_LABEL = cfg.timezoneLabel || '';
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const $ = (s, root = document) => root.querySelector(s);
  const $$ = (s, root = document) => [...root.querySelectorAll(s)];

  // ── Тост ──
  const toastEl = $('#toast');
  let toastTimer;
  window.toast = (text) => {
    toastEl.textContent = text;
    toastEl.classList.add('is-shown');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('is-shown'), 2200);
  };

  // ── Навигация: фон при скролле + плашка под активным разделом ──
  const nav = $('#nav');
  const links = $$('.nav__links a');
  const tabLinks = $$('.tabbar a');
  const pill = $('.nav__pill');
  const onScroll = () => nav.classList.toggle('is-scrolled', scrollY > 8);
  addEventListener('scroll', onScroll, { passive: true });
  onScroll();

  const movePill = (link) => {
    links.forEach((a) => a.classList.toggle('is-active', a === link));
    tabLinks.forEach((a) => a.classList.toggle('is-active', Boolean(link) && a.getAttribute('href') === link.getAttribute('href')));
    if (!link) { pill.style.opacity = 0; return; }
    pill.style.opacity = 1;
    pill.style.width = `${link.offsetWidth}px`;
    pill.style.transform = `translateX(${link.offsetLeft}px)`;
  };
  const sections = links.map((a) => $(a.getAttribute('href')));
  const spy = () => {
    const line = innerHeight * 0.35;
    let current = null;
    sections.forEach((s, i) => { if (s.getBoundingClientRect().top < line) current = links[i]; });
    if (innerHeight + scrollY >= document.body.scrollHeight - 4) current = links[links.length - 1];
    movePill(current);
  };
  addEventListener('scroll', spy, { passive: true });
  addEventListener('resize', spy);
  spy();

  // ── Появление при скролле: соседи в одной сетке выходят лесенкой ──
  const io = new IntersectionObserver((entries) => {
    entries.forEach((e) => {
      if (!e.isIntersecting) return;
      e.target.classList.add('is-in');
      io.unobserve(e.target);
    });
  }, { rootMargin: '0px 0px -8% 0px', threshold: 0.08 });
  $$('.reveal').forEach((el) => {
    const siblings = [...el.parentElement.children].filter((c) => c.classList.contains('reveal'));
    el.style.setProperty('--d', `${Math.min(siblings.indexOf(el), 5) * 0.07}s`);
    io.observe(el);
  });

  // ── Табы проектов ──
  const tabs = $$('.tab');
  const tabPill = $('.tabs__pill');
  const placeTabPill = (tab) => {
    tabPill.style.width = `${tab.offsetWidth}px`;
    tabPill.style.height = `${tab.offsetHeight}px`;
    tabPill.style.transform = `translate(${tab.offsetLeft}px, ${tab.offsetTop}px)`;
  };
  const selectTab = (tab, focus) => {
    tabs.forEach((t) => {
      const on = t === tab;
      t.classList.toggle('is-active', on);
      t.setAttribute('aria-selected', on);
      t.tabIndex = on ? 0 : -1;
    });
    $$('[data-panel]').forEach((p) => {
      const on = p.dataset.panel === tab.dataset.tab;
      p.hidden = !on;
      if (on) {
        p.classList.remove('is-entering');
        void p.offsetWidth;
        p.classList.add('is-entering');
      }
    });
    placeTabPill(tab);
    if (focus) tab.focus();
  };
  tabs.forEach((tab, i) => {
    tab.addEventListener('click', () => selectTab(tab));
    tab.addEventListener('keydown', (e) => {
      const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
      if (step) selectTab(tabs[(i + step + tabs.length) % tabs.length], true);
    });
  });
  addEventListener('resize', () => placeTabPill($('.tab.is-active')));
  document.fonts.ready.then(() => { placeTabPill($('.tab.is-active')); spy(); });
  placeTabPill($('.tab.is-active'));

  // ── Часы по Риге ──
  const fmt = (opts) => new Intl.DateTimeFormat('ru-RU', { timeZone: TZ, ...opts });
  const hm = fmt({ hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const hms = fmt({ hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  const dateFmt = { format: (d) => `${fmt({ weekday: 'short' }).format(d)} ${fmt({ day: 'numeric' }).format(d)} ${fmt({ month: 'short' }).format(d)}` };
  const offset = () => {
    const name = new Intl.DateTimeFormat('en-US', { timeZone: TZ, timeZoneName: 'shortOffset' })
      .formatToParts(new Date()).find((p) => p.type === 'timeZoneName').value;
    return name.replace('GMT', 'UTC');
  };
  // Часы на экране айфона: «00:00» шире, чем «11:11», и без подгонки цифры вылезают за экран.
  // Меряем строку на canvas (поворот телефона на замер не влияет) и сжимаем по ширине, высота не меняется.
  const measure = document.createElement('canvas').getContext('2d');
  const fitLockClock = (el) => {
    const cs = getComputedStyle(el);
    measure.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    const text = el.textContent;
    const width = measure.measureText(text).width + (parseFloat(cs.letterSpacing) || 0) * text.length;
    const room = el.clientWidth - 16;          // по 8 px воздуха от краёв экрана
    if (width > 0 && room > 0) el.style.setProperty('--fit', Math.min(1, room / width).toFixed(3));
  };
  const fitAllClocks = () => $$('[data-clock="lock"]').forEach(fitLockClock);
  document.fonts.ready.then(fitAllClocks);
  addEventListener('resize', fitAllClocks);

  const tick = () => {
    const now = new Date();
    $$('[data-clock="short"]').forEach((el) => { el.textContent = `${hm.format(now)} · ${TZ_LABEL || offset()}`; });
    $$('[data-clock="full"]').forEach((el) => { el.textContent = `${hms.format(now)}${TZ_LABEL ? ` ${TZ_LABEL}` : ''}`; });
    $$('[data-clock="lock"]').forEach((el) => {
      const text = hm.format(now);
      if (el.textContent === text) return;
      el.textContent = text;
      fitLockClock(el);
    });
    const d = $('#iphone-date');
    if (d) d.textContent = dateFmt.format(now);
  };
  tick();
  setInterval(tick, 1000);

  // ── Копирование адресов ──
  $$('[data-copy]').forEach((btn) => btn.addEventListener('click', async () => {
    const text = btn.dataset.copy;
    try {
      await navigator.clipboard.writeText(text);
    } catch (_) {
      const ta = Object.assign(document.createElement('textarea'), { value: text });
      document.body.append(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    toast(`${btn.dataset.copyLabel} скопирован`);
  }));

  // ── Блик на стекле: светлая дуга по кромке идёт за курсором ──
  const GLASS = '.panel, .card, .strip, .spec, .tabs';
  let lit = null;
  addEventListener('pointermove', (e) => {
    if (e.pointerType !== 'mouse') return;
    const el = e.target.closest && e.target.closest(GLASS);
    if (lit && lit !== el) { lit.style.removeProperty('--lx'); lit.style.removeProperty('--ly'); }
    lit = el;
    if (!el) return;
    const r = el.getBoundingClientRect();
    el.style.setProperty('--lx', `${(e.clientX - r.left).toFixed(0)}px`);
    el.style.setProperty('--ly', `${(e.clientY - r.top).toFixed(0)}px`);
  }, { passive: true });

  // ── Рябь от нажатия на всём кликабельном ──
  const RIPPLE = '.btn, .card--link, .tab, .icon-btn, a.strip__item, .top__row, .now__last';
  document.addEventListener('pointerdown', (e) => {
    const el = e.target.closest(RIPPLE);
    if (!el || reduced) return;
    el.classList.add('has-ripple');
    const r = el.getBoundingClientRect();
    const size = Math.hypot(r.width, r.height) * 2;
    const dot = document.createElement('span');
    dot.className = 'ripple';
    dot.style.cssText = `width:${size}px;height:${size}px;left:${e.clientX - r.left - size / 2}px;top:${e.clientY - r.top - size / 2}px`;
    el.append(dot);
    dot.addEventListener('animationend', () => dot.remove());
  });

  // Поворот и наклон на разных слоях, чтобы движение мыши не прерывало анимацию.
  const phone = $('#iphone');
  if (phone) {
    const stage = phone.closest('.phone-stage');
    const button = $('#phone-flip');
    let introTimer;
    let intro;
    let flipped = false;
    const showFace = (back) => {
      flipped = back;
      phone.style.setProperty('--flip', back ? '180deg' : '0deg');
      const action = back ? 'Показать экран iPhone' : 'Показать заднюю панель iPhone';
      phone.setAttribute('aria-label', action);
      button.setAttribute('aria-label', 'Повернуть. ' + action);
    };
    const flip = () => {
      intro?.disconnect();
      clearTimeout(introTimer);
      showFace(!flipped);
    };
    phone.addEventListener('click', flip);
    phone.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      if (!e.repeat) flip();
    });
    button.addEventListener('click', flip);

    if (!reduced) {
      stage.addEventListener('pointermove', (e) => {
        if (e.pointerType !== 'mouse') return;
        const r = stage.getBoundingClientRect();
        const x = (e.clientX - r.left) / r.width - 0.5;
        const y = (e.clientY - r.top) / r.height - 0.5;
        phone.classList.add('is-tracking');
        phone.style.setProperty('--ry', `${x * 22}deg`);
        phone.style.setProperty('--rx', `${-y * 14}deg`);
      });
      stage.addEventListener('pointerleave', () => {
        phone.classList.remove('is-tracking');
        phone.style.setProperty('--ry', '0deg');
        phone.style.setProperty('--rx', '0deg');
      });

      // Запускаем первый поворот только один раз. Любое действие посетителя его отменяет.
      showFace(true);
      intro = new IntersectionObserver(([entry]) => {
        if (!entry.isIntersecting) return;
        intro.disconnect();
        introTimer = setTimeout(() => showFace(false), 650);
      }, { threshold: 0.5 });
      intro.observe(phone);
    }
  }
})();
