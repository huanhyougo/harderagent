import { useEffect, useState } from 'react';
import { z } from 'zod';
import { SettingsSchema, MODEL_TOKEN_LIMITS, ModelCapabilitySchema, ModelListSchema, EdaCapabilitySchema, type Settings, type Capabilities, type Project } from '@harderagent/contracts';
import { DesignConstraintsEditor } from './DesignConstraintsEditor';
import { PlugZap, ShieldCheck, LoaderCircle, CircuitBoard, AlertCircle, Search, Sun } from 'lucide-react';
import { api } from './api';
import { UI_SCALE_MIN, UI_SCALE_MAX, type ThemeMode, type ScalePreference, type ResolvedTheme } from './uiPreferences';

type AppearanceProps = {
  themeMode: ThemeMode;
  onThemeModeChange: (mode: ThemeMode) => void;
  scalePref: ScalePreference;
  onScalePrefChange: (pref: ScalePreference) => void;
  resolvedTheme: ResolvedTheme;
  resolvedScalePct: number;
};

const PublicSettings = z.object({ settings: SettingsSchema, keyConfigured: z.boolean() });
function profile(settings: Settings) {
  try { const url = new URL(settings.modelBaseUrl); if (url.pathname === '/') url.pathname = '/v1'; return `${settings.modelProtocol}:${url.href.replace(/\/+$/, '')}`; }
  catch { return ''; }
}
export function SettingsBody({ capabilities, refresh, onError, onClose, project, busyRun, onApplied, appearance }: { capabilities: Capabilities | null; refresh: () => Promise<void>; onError: (message: string) => void; onClose: () => void; project: Project | null; busyRun: boolean; onApplied: () => Promise<void>; appearance?: AppearanceProps }) {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [saved, setSaved] = useState<Settings | null>(null);
  const [keyConfigured, setKeyConfigured] = useState(false);
  const [apiKey, setApiKey] = useState('');
  const [clearApiKey, setClearApiKey] = useState(false);
  const [contextTokens, setContextTokens] = useState('');
  const [outputTokens, setOutputTokens] = useState('');
  const [models, setModels] = useState<z.infer<typeof ModelListSchema>['models']>([]);
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState('');
  useEffect(() => { let active = true; api('/settings', PublicSettings).then(r => { if (active) {
    setSettings(r.settings); setSaved(r.settings); setKeyConfigured(r.keyConfigured);
    setContextTokens(String(r.settings.modelContextTokens ?? MODEL_TOKEN_LIMITS.context.default));
    setOutputTokens(String(r.settings.modelMaxOutputTokens ?? MODEL_TOKEN_LIMITS.output.default));
  } }).catch(e => { if (active) onError(e.message); }); return () => { active = false; }; }, []);
  const sameProfile = !!settings && !!saved && profile(settings) === profile(saved);
  const hasSavedKey = sameProfile && keyConfigured;
  const tokensUnchanged = saved && Number(contextTokens) === (saved.modelContextTokens ?? MODEL_TOKEN_LIMITS.context.default) && Number(outputTokens) === (saved.modelMaxOutputTokens ?? MODEL_TOKEN_LIMITS.output.default);
  const verified = settings && saved && tokensUnchanged && JSON.stringify(settings) === JSON.stringify(saved) && !apiKey && !clearApiKey && capabilities?.model.status === 'verified';
  function changeConnection(patch: Partial<Settings>) {
    if (!settings) return;
    setSettings({ ...settings, ...patch, modelName: '' }); setModels([]); setApiKey(''); setClearApiKey(false); setNotice('');
  }
  async function perform(kind: 'save' | 'model' | 'models' | 'eda') {
    if (!settings || busy) return;
    setBusy(kind); setNotice('');
    try {
      const credentials = { ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}), ...(clearApiKey ? { clearApiKey: true } : {}) };
      if (kind === 'models') {
        const result = await api('/model/models', ModelListSchema, 'POST', { modelProtocol: settings.modelProtocol, modelBaseUrl: settings.modelBaseUrl, ...credentials });
        setModels(result.models);
        if (result.models.length && !settings.modelName) setSettings({ ...settings, modelName: result.models[0].id });
        setNotice(result.models.length ? `已获取 ${result.models.length} 个模型${result.truncated ? '（列表已截断）' : ''}，请选择后保存。` : '接口返回空列表，可手动填写模型名称。');
        return;
      }
      const configured = SettingsSchema.safeParse({ ...settings, modelContextTokens: Number(contextTokens), modelMaxOutputTokens: Number(outputTokens) });
      if (!configured.success) throw new Error(configured.error.issues[0].message);
      const result = await api('/settings', PublicSettings, 'PUT', { ...configured.data, ...credentials });
      setSettings(result.settings); setSaved(result.settings); setKeyConfigured(result.keyConfigured); setApiKey(''); setClearApiKey(false);
      setContextTokens(String(result.settings.modelContextTokens ?? MODEL_TOKEN_LIMITS.context.default));
      setOutputTokens(String(result.settings.modelMaxOutputTokens ?? MODEL_TOKEN_LIMITS.output.default));
      if (kind === 'model') { const result = await api('/model/check', ModelCapabilitySchema, 'POST'); setNotice(result.reason); }
      else if (kind === 'eda') { const result = await api('/eda/check', EdaCapabilitySchema, 'POST'); setNotice(result.reason); }
      else setNotice('设置已保存到本机。');
    } catch (e) { setNotice((e as Error).message); }
    finally { if (kind !== 'models') await refresh().catch(e => onError(e.message)); setBusy(''); }
  }
  return <><div className="settings-body">{settings ? <>
    <div className="settings-section-label"><PlugZap size={17} /><h3>模型服务</h3><span className={`muted-tag ${verified ? 'success' : ''}`}>{verified ? '工具调用已验证' : '待连接验证'}</span></div>
    <label className="field">API 协议<select value={settings.modelProtocol} disabled={!!busy} onChange={e => {
      const protocol = e.target.value as Settings['modelProtocol'];
      const official = ['https://api.openai.com/v1', 'https://api.anthropic.com/v1'].includes(settings.modelBaseUrl);
      changeConnection({ modelProtocol: protocol, ...(official ? { modelBaseUrl: protocol === 'anthropic' ? 'https://api.anthropic.com/v1' : 'https://api.openai.com/v1' } : {}) });
    }}><option value="openai">OpenAI 兼容 · Chat Completions</option><option value="anthropic">Anthropic（A 社）· Messages</option></select></label>
    <label className="field">API Base URL<input type="url" value={settings.modelBaseUrl} disabled={!!busy} onChange={e => changeConnection({ modelBaseUrl: e.target.value })} placeholder={settings.modelProtocol === 'anthropic' ? 'https://api.anthropic.com/v1' : 'https://api.example.com/v1'} /></label>
    <p className="field-help">填写服务商提供的 API 地址；根地址会补上 /v1，自定义路径按原样使用。模型回复使用流式接收。</p>
    <label className="field">API Key<input type="password" value={apiKey} disabled={!!busy || clearApiKey} onChange={e => setApiKey(e.target.value)} placeholder={hasSavedKey ? '留空保留此地址已保存的密钥' : '粘贴此服务的 API Key'} autoComplete="new-password" spellCheck={false} maxLength={4000} /></label>
    <div className="credential-note"><ShieldCheck size={17} /><div><strong>{clearApiKey ? '保存后清除此地址的密钥' : hasSavedKey ? '服务端密钥已配置' : '服务端密钥尚未配置'}</strong><p>密钥加密保存在本机服务端，保存后输入框清空；切换协议或地址需使用对应密钥。</p></div></div>
    {hasSavedKey && <label className="settings-checkbox"><input type="checkbox" checked={clearApiKey} disabled={!!busy} onChange={e => { setClearApiKey(e.target.checked); setApiKey(''); }} />清除当前地址已保存的密钥</label>}
    <div className="model-picker"><button className="button" onClick={() => perform('models')} disabled={!!busy || clearApiKey}>{busy === 'models' ? <LoaderCircle size={16} className="spin" /> : <Search size={16} />}获取模型列表</button><span>可使用当前输入，获取后再保存</span></div>
    {models.length > 0 && <label className="field">选择模型<select value={models.some(m => m.id === settings.modelName) ? settings.modelName : ''} disabled={!!busy} onChange={e => setSettings({ ...settings, modelName: e.target.value })}><option value="">请选择或手动填写</option>{models.map(m => <option key={m.id} value={m.id}>{m.name === m.id ? m.id : `${m.name} · ${m.id}`}</option>)}</select></label>}
    <label className="field">模型名称<input value={settings.modelName} disabled={!!busy} onChange={e => setSettings({ ...settings, modelName: e.target.value })} placeholder="从列表选择，或填写服务提供的准确模型 ID" maxLength={200} /></label>
    <div className="model-token-fields">
      <label className="field">上下文长度（tokens）<input type="number" min={MODEL_TOKEN_LIMITS.context.min} max={MODEL_TOKEN_LIMITS.context.max} step={1} value={contextTokens} disabled={!!busy} onChange={e => { setContextTokens(e.target.value); setNotice(''); }} /></label>
      <label className="field">输出 token 上限<input type="number" min={MODEL_TOKEN_LIMITS.output.min} max={MODEL_TOKEN_LIMITS.output.max} step={1} value={outputTokens} disabled={!!busy} onChange={e => { setOutputTokens(e.target.value); setNotice(''); }} /></label>
    </div>
    <p className="field-help">填写服务商支持的数值。上下文包含输入与输出，输出上限需小于上下文长度。输入按保守估算优先收缩较早对话，当前需求、工程规则及本轮工具结果保留。设置适用于连接测试、聊天、规划和模块研究。</p>
    <button className="button" onClick={() => perform('model')} disabled={!!busy}>{busy === 'model' ? <LoaderCircle size={16} className="spin" /> : <PlugZap size={16} />}测试模型与工具调用</button>
    <div className="settings-section-label eda-label"><CircuitBoard size={17} /><h3>嘉立创专业版</h3><span className="muted-tag">CLI 未验证</span></div>
    <label className="field">客户端路径<input value={settings.cliPath} disabled={!!busy} onChange={e => setSettings({ ...settings, cliPath: e.target.value })} /></label>
    <div className="eda-note"><AlertCircle size={16} /><p>{capabilities?.eda.reason ?? '需要 4.1.70 及以上版本。版本满足后，仍需完成实际 CLI 验证。'}</p></div>
    <button className="button" onClick={() => perform('eda')} disabled={!!busy}>{busy === 'eda' ? <LoaderCircle size={16} className="spin" /> : <Search size={16} />}检查客户端版本</button>
    <DesignConstraintsEditor project={project} busyRun={busyRun} onApplied={onApplied} />
    {appearance && (
      <>
        <div className="settings-section-label eda-label"><Sun size={17} /><h3>外观与界面大小</h3><span className="muted-tag">{appearance.resolvedTheme === 'light' ? '当前纯白' : '当前纯黑'} · {appearance.resolvedScalePct}%</span></div>
        <div className="appearance-settings-card">
          <div className="scale-popover-row">
            <div><span>主题模式（支持跟随系统与日出白天）</span><strong>{appearance.themeMode === 'system' ? '跟随系统' : appearance.themeMode === 'daylight' ? '日出白天 (06:30–18:30)' : appearance.themeMode === 'light' ? '纯白' : '纯黑'}</strong></div>
            <div className="scale-presets">
              <button type="button" className={appearance.themeMode === 'system' ? 'active' : ''} onClick={() => appearance.onThemeModeChange('system')}>跟随系统</button>
              <button type="button" className={appearance.themeMode === 'daylight' ? 'active' : ''} onClick={() => appearance.onThemeModeChange('daylight')}>日出白天</button>
              <button type="button" className={appearance.themeMode === 'light' ? 'active' : ''} onClick={() => appearance.onThemeModeChange('light')}>纯白</button>
              <button type="button" className={appearance.themeMode === 'dark' ? 'active' : ''} onClick={() => appearance.onThemeModeChange('dark')}>纯黑</button>
            </div>
          </div>
          <div className="scale-popover-row">
            <div><span>字体与面板尺度</span><strong>{appearance.scalePref === 'auto' ? `自动适配 (${appearance.resolvedScalePct}%)` : `${appearance.resolvedScalePct}%`}</strong></div>
            <input type="range" min={UI_SCALE_MIN} max={UI_SCALE_MAX} step={5} value={appearance.resolvedScalePct} aria-label="设置弹窗字体缩放" onChange={e => appearance.onScalePrefChange(Number(e.target.value))} />
            <div className="scale-presets">
              <button type="button" className={appearance.scalePref === 'auto' ? 'active' : ''} onClick={() => appearance.onScalePrefChange('auto')}>自动</button>
              <button type="button" className={appearance.scalePref === 85 ? 'active' : ''} onClick={() => appearance.onScalePrefChange(85)}>紧凑 85%</button>
              <button type="button" className={appearance.scalePref === 100 ? 'active' : ''} onClick={() => appearance.onScalePrefChange(100)}>标准 100%</button>
              <button type="button" className={appearance.scalePref === 115 ? 'active' : ''} onClick={() => appearance.onScalePrefChange(115)}>放大 115%</button>
            </div>
          </div>
        </div>
      </>
    )}
    {notice && <div className="settings-notice" role="status">{notice}</div>}
  </> : <div className="loading-state"><LoaderCircle className="spin" />正在读取配置…</div>}</div>
    <div className="dialog-actions"><button className="button" onClick={onClose}>关闭</button><button className="button primary" onClick={() => perform('save')} disabled={!!busy || !settings}>{busy === 'save' && <LoaderCircle size={16} className="spin" />}保存设置</button></div>
  </>;
}
