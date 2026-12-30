export function registerUpdateBadge(ctx, name, {createElement: h, useState, useEffect}) {
  const slot = 'plugins.detail.badge';
  const labels = {
    checking: '正在检查更新…', checked: '已是最新', updated: '已更新',
    disabled: '自动更新已关闭', unsupported: '仅支持手动更新', inactive: '仅桌面端自动更新',
    skipped: '更新检查失败', unlisted: '暂无可用更新', unavailable: '更新状态不可用'
  };
  function Badge() {
    const [view, setView] = useState(null);
    useEffect(() => {
      const lifetime = new AbortController();
      let timer;
      async function refresh() {
        try {
          const response = await fetch('/api/' + name + '/update-status', {
            headers: {'x-dsh-update-status':'1'}, cache:'no-store', mode:'same-origin',
            signal:AbortSignal.any([lifetime.signal, AbortSignal.timeout(6000)])
          });
          if (!response.ok) throw Error('status unavailable');
          const next = await response.json();
          if (lifetime.signal.aborted) return;
          setView(next);
          // Read only the local snapshot while work is in flight. Never trigger a release check.
          if (['checking','downloading','verifying'].includes(next.state)) timer = setTimeout(refresh, 1200);
        } catch {
          if (!lifetime.signal.aborted) setView({state:'unavailable'});
        }
      }
      refresh();
      return () => { lifetime.abort(); clearTimeout(timer); };
    }, []);
    if (!view) return null;
    const {state, version, time} = view;
    const message = {
      pending: '新版 v' + version + ' · 退出后安装',
      downloading: '发现新版 v' + version + ' · 下载中',
      verifying: '新版 v' + version + ' · 校验中',
      incompatible: '新版 v' + version + ' · DSH 不兼容'
    }[state] ?? labels[state] ?? labels.unavailable;
    const success = state === 'checked' || state === 'updated';
    const warn = ['skipped','incompatible','unavailable'].includes(state);
    const accent = success ? '#148050' : warn ? '#b46a08' : '#316edb';
    const emphasis = success || warn || ['pending','verifying','downloading'].includes(state);
    const icon = success ? 'M3 8l3 3 7-7' : warn ? 'M8 3v6m0 3v.5' : 'M8 13V3M3 8l5-5 5 5';
    return h('span', {
      role:'status', 'aria-live':'polite', 'data-update-state':state,
      title: message + (state === 'pending' ? '。请从托盘完全退出 DSH，下次启动生效。' : '') +
        (time ? ' · ' + new Date(time).toLocaleString() : ''),
      style:{ display:'inline-flex', alignItems:'center', gap:4, padding:'3px 9px', borderRadius:99,
        fontSize:12, fontWeight:500, lineHeight:'18px', maxWidth:'100%', overflowWrap:'anywhere',
        color:emphasis ? 'color-mix(in srgb, ' + accent + ' 72%, var(--dsw-alias-label-primary, currentColor))' : 'inherit',
        background: 'color-mix(in srgb, currentColor 10%, transparent)' }
    }, emphasis && h('svg',{width:14,height:14,viewBox:'0 0 16 16',fill:'none',stroke:'currentColor',
      strokeWidth:1.8,strokeLinecap:'round',strokeLinejoin:'round','aria-hidden':true,style:{flexShrink:0}},
      h('path',{d:icon})), message);
  }
  ctx.slots.inject(slot, () => ctx.slots.register({name:slot, id:name + '.update-status'}, ({subject}) =>
    subject?.kind === 'bundle' && subject.pkg?.name === name && subject.pkg.enabled ? h(Badge) : null));
}
