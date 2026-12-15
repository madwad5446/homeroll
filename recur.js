// Homeroll date and repeat rules. Dates are 'YYYY-MM-DD' strings in the household's local time.
(function (root) {
  const pad = n => String(n).padStart(2, '0');
  const DN = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

  function ymd(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
  function parts(s) { return s.split('-').map(Number); }
  function dayNum(s) { const [y, m, d] = parts(s); return Math.round(Date.UTC(y, m - 1, d) / 86400000); }
  function addDays(s, n) {
    const [y, m, d] = parts(s);
    const t = new Date(Date.UTC(y, m - 1, d + n));
    return t.getUTCFullYear() + '-' + pad(t.getUTCMonth() + 1) + '-' + pad(t.getUTCDate());
  }
  // 1970-01-01 was a Thursday (4)
  function dow(s) { return (((dayNum(s) + 4) % 7) + 7) % 7; }
  function daysInMonth(y, m) { return new Date(Date.UTC(y, m, 0)).getUTCDate(); } // m is 1-12
  function weekStart(s) { return addDays(s, -dow(s)); } // weeks start Sunday
  function every(r) { const e = parseInt(r && r.every, 10); return e > 0 ? e : 1; }

  function matches(ch, s) {
    if (s < ch.start_date) return false;
    if (ch.end_date && s > ch.end_date) return false;
    const r = ch.recurrence || { type: 'once' };
    const e = every(r);
    const diff = dayNum(s) - dayNum(ch.start_date);
    if (r.type === 'interval') {
      if (r.unit === 'day') return diff % e === 0;
      if (r.unit === 'week') return diff % (7 * e) === 0;
      if (r.unit === 'month') {
        const [y1, m1, d1] = parts(ch.start_date);
        const [y2, m2, d2] = parts(s);
        const md = (y2 - y1) * 12 + (m2 - m1);
        if (md < 0 || md % e !== 0) return false;
        return d2 === Math.min(d1, daysInMonth(y2, m2));
      }
      return false;
    }
    if (r.type === 'weekdays') {
      const days = r.days || [];
      if (!days.includes(dow(s))) return false;
      if (e === 1) return true;
      const weeks = (dayNum(weekStart(s)) - dayNum(weekStart(ch.start_date))) / 7;
      return weeks % e === 0;
    }
    return s === ch.start_date;
  }

  function label(r) {
    r = r || { type: 'once' };
    const e = every(r);
    if (r.type === 'interval') {
      const u = ['day', 'week', 'month'].includes(r.unit) ? r.unit : 'day';
      if (e === 1) return { day: 'Every day', week: 'Every week', month: 'Every month' }[u];
      return 'Every ' + e + ' ' + u + 's';
    }
    if (r.type === 'weekdays') {
      const days = (r.days || []).slice().sort((a, b) => a - b);
      if (days.length === 7 && e === 1) return 'Every day';
      const list = days.map(i => DN[i]).join(', ');
      return e === 1 ? 'Every ' + list : 'Every ' + e + ' weeks on ' + list;
    }
    return 'One time';
  }

  const api = { ymd, dayNum, addDays, dow, weekStart, daysInMonth, matches, label, DN };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.Recur = api;
})(this);
