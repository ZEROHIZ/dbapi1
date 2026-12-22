/*
  文件职责：后台管理系统 SPA 核心控制器 (admin.js)
  核心职责：
    1. 预加载所有 HTML 模板片段并将其注入主 DOM 中；
    2. 合并所有分页 (Accounts, Browser Accounts, Models, Jimeng Models, Usage, Auth, Settings) 的 Vue 3 响应式状态、计算属性及 API 请求方法；
    3. 控制单页面路由切换（通过 URL hash 侦听）与 0ms 零延迟无缝切换体验。
*/

const { createApp, ref, computed, onMounted, nextTick, watch } = Vue;

// 模板加载清单
async function preloadTemplates() {
    const modules = ['accounts', 'browser-accounts', 'models', 'media-gallery', 'usage', 'auth', 'settings', 'request-logs', 'playground'];
    await Promise.all(modules.map(async (mod) => {
        try {
            const html = await fetch(`templates/${mod}.html`).then(r => {
                if (!r.ok) throw new Error(`HTTP ${r.status}`);
                return r.text();
            });
            const el = document.getElementById(`${mod}-placeholder`);
            if (el) {
                el.outerHTML = html;
            }
        } catch (e) {
            console.error(`加载模块 ${mod} 模板失败:`, e);
        }
    }));
}

// 启动 Vue 应用
preloadTemplates().then(() => {
    createApp({
        setup() {
            // --- 全局及导航状态 ---
            const activePage = ref('dashboard');
            const isDark = ref(document.documentElement.classList.contains('dark'));
            const loading = ref(false);
            const version = ref('V2.1.0-PREMIUM');
            const authorized = ref(false);
            const loginPass = ref('');
            const loginError = ref(null);
            const toasts = ref([]);

            const navItems = [
                { id: 'dashboard', name: '仪表盘', icon: 'layout-dashboard' },
                { id: 'accounts', name: '渠道管理', icon: 'users' },
                { id: 'browser-accounts', name: '浏览器账号', icon: 'monitor' },
                { id: 'models', name: '模型管理', icon: 'box' },
                { id: 'media-gallery', name: '媒体库', icon: 'image' },
                { id: 'request-logs', name: '请求日志', icon: 'file-text' },
                { id: 'playground', name: '测试页面', icon: 'play-circle' },
                { id: 'usage', name: '统计分析', icon: 'line-chart' },
                { id: 'auth', name: '鉴权管理', icon: 'key' },
                { id: 'settings', name: '系统设置', icon: 'settings' },
            ];

            const currentPageTitle = computed(() => navItems.find(i => i.id === activePage.value)?.name);
            const currentPageDesc = computed(() => {
                const descMap = {
                    dashboard: '系统核心数据看板。',
                    accounts: '实时监控与渠道调度管理。',
                    'browser-accounts': '管理手动登录的浏览器档案与指纹状态。',
                    models: '管理可用的模型版本与上游映射。',
                    'jimeng-models': '管理即梦模型及其 CN/US/ASIA 区域后端映射。',
                    'media-gallery': '集中查看与清理后台异步生成的图片、视频及音乐文件。',
                    'request-logs': '查看 Flow2API 风格结构化 API 请求 Payload、响应与状态。',
                    playground: '在 Flow2API 风格模型测试广场中可视化调试生成效果。',
                    usage: '多维分析接口消耗趋势。',
                    auth: '独立管理随机 API Key、客户端直传策略与后台登录密码。',
                    settings: '全局参数定义与行为约束。'
                };
                return descMap[activePage.value] || '系统管理后台';
            });

            const refreshIcons = (delay = 50) => {
                setTimeout(() => {
                    try {
                        if (window.lucide && typeof window.lucide.createIcons === 'function') {
                            window.lucide.createIcons();
                        }
                    } catch (e) {
                        // 隔离第三方 Lucide 原生 DOM 替换对 Vue 渲染树的干扰
                    }
                }, delay);
            };

            const showToast = (title, msg, type = 'success') => {
                const id = Date.now();
                toasts.value.push({ id, title, msg, type });
                setTimeout(() => {
                    toasts.value = toasts.value.filter(t => t.id !== id);
                    refreshIcons();
                }, 3000);
                refreshIcons();
            };

            const toggleTheme = () => {
                isDark.value = !isDark.value;
                document.documentElement.classList.toggle('dark');
                localStorage.setItem('theme', isDark.value ? 'dark' : 'light');
                refreshIcons();
            };

            const formatNumber = (num) => {
                if (num >= 1000) return (num / 1000).toFixed(1) + 'k';
                return num;
            };

            // --- 鉴权相关 ---
            const getHeaders = () => {
                return {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${localStorage.getItem('admin_pass') || ''}`
                };
            };

            const login = async () => {
                const pass = loginPass.value;
                if (!pass) return;
                try {
                    const res = await fetch('/admin/login', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ password: pass })
                    });
                    const data = await res.json();
                    if (data.code === 0) {
                        localStorage.setItem('admin_pass', pass);
                        authorized.value = true;
                        fetchData();
                    } else {
                        loginError.value = "密码错误，请重试。";
                    }
                } catch (e) {
                    loginError.value = "系统连接异常。";
                }
            };

            const logout = () => {
                localStorage.removeItem('admin_pass');
                authorized.value = false;
                loginPass.value = '';
            };

            // --- 数据源状态 ---
            const stats = ref({
                totalAccounts: 0, enabledAccounts: 0,
                statusCounts: { idle: 0, busy: 0, cooldown: 0 },
                queue: 0, totalTokens: 0, storageUsed: 42
            });
            const accounts = ref([]);
            const models = ref([]);
            const browserAccounts = ref([]);
            const jimengModels = ref([]);
            const providers = ref([]);
            const settings = ref({
                cooldownTime: 10000,
                defaultModel: 'doubao',
                opendoubaoModel: 'doubao-image',
                apiKeys: '',
                allowDirectSession: true,
                videoTimeout: 180000,
                imageGenerationDelayMs: 3000,
                browserProbeIntervalMinutes: 720,
                browserProbeHeadless: true,
                browserExecutablePath: '',
                doubaoRequestMode: 'auto',
                doubaoBrowserIdleCloseSeconds: 60,
                doubaoBrowserWindowMode: 'offscreen'
            });
            const policies = ref([]);

            // --- 统计分析与图表相关 ---
            const chartView = ref('day');
            const tokenChartData = ref([]);
            const usageChartData = ref([]);
            const usageChartLabels = ref(['周一', '周二', '周三', '周四', '周五', '周六', '周日']);

            const requestMix = computed(() => {
                const u = stats.value.usage || { chat: 0, image: 0, video: 0, music: 0 };
                const total = u.chat + u.image + u.video + (u.music || 0);
                if (total === 0) return [
                    { name: '对话 (Chat)', value: 0, color: 'bg-indigo-500' },
                    { name: '绘画 (Image)', value: 0, color: 'bg-emerald-500' },
                    { name: '视频 (Video)', value: 0, color: 'bg-orange-500' },
                    { name: '音乐 (Music)', value: 0, color: 'bg-pink-500' },
                ];
                return [
                    { name: '对话 (Chat)', value: Math.round((u.chat / total) * 100), color: 'bg-indigo-500' },
                    { name: '绘画 (Image)', value: Math.round((u.image / total) * 100), color: 'bg-emerald-500' },
                    { name: '视频 (Video)', value: Math.round((u.video / total) * 100), color: 'bg-orange-500' },
                    { name: '音乐 (Music)', value: Math.round(((u.music || 0) / total) * 100), color: 'bg-pink-500' },
                ];
            });

            const resourceEfficiency = computed(() => {
                const total = stats.value.totalAccounts || 0;
                const enabled = stats.value.enabledAccounts || 0;
                const efficiency = total > 0 ? Math.round((enabled / total) * 100) : 0;
                return [
                    { label: '渠道启用率', value: efficiency },
                    { label: '系统稳定性', value: 100 },
                    { label: '服务可用性', value: stats.value.enabledAccounts > 0 ? 100 : 0 }
                ];
            });

            const generateTrendData = async () => {
                try {
                    const res = await fetch('/admin/stats/history', { headers: getHeaders() }).then(r => r.json());
                    const history = res.data || { hourly: {}, daily: {} };

                    if (chartView.value === 'day') {
                        const labels = [];
                        const data = [];
                        const now = new Date();
                        for (let i = 23; i >= 0; i--) {
                            const d = new Date(now.getTime() - i * 3600 * 1000);
                            const hStr = `${d.toISOString().split('T')[0]} ${d.getHours().toString().padStart(2, '0')}:00`;
                            labels.push(`${d.getHours()}:00`);
                            data.push(Math.round((history.hourly[hStr] || 0) / 1000));
                        }
                        usageChartLabels.value = labels;
                        tokenChartData.value = data;
                    } else {
                        const labels = [];
                        const data = [];
                        const now = new Date();
                        const weekDays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
                        for (let i = 6; i >= 0; i--) {
                            const d = new Date(now.getTime() - i * 24 * 3600 * 1000);
                            const dStr = d.toISOString().split('T')[0];
                            labels.push(weekDays[d.getDay()]);
                            data.push(Math.round((history.daily[dStr] || 0) / 1000));
                        }
                        usageChartLabels.value = labels;
                        tokenChartData.value = data;
                    }
                    usageChartData.value = tokenChartData.value.map(v => Math.floor(v * 0.8));
                } catch (e) {
                    console.error("加载趋势数据失败:", e);
                }
            };

            const toggleChartView = (view) => {
                chartView.value = view;
                generateTrendData();
                refreshIcons();
            };

            // --- 渠道管理 (Accounts) 逻辑 ---
            const searchQuery = ref('');
            const channelFilter = ref('all');
            const editingId = ref(null);
            const modal = ref({ show: false, titleCn: '', descCn: '' });
            const newAcc = ref({
                type: 'doubao', name: '', token: '', remark: '',
                apiKey: '', baseUrl: '', weight: 1,
                webId: '', deviceId: '', userId: '',
                limitImage: 60, limitVideo: 0, limitMusic: 0,
                isChat: true, isImage: true, isVideo: false, isMusic: false,
                skipHealthCheck: false,
                models: '', mergePolicy: 'merge'
            });

            const channelNames = computed(() => {
                const names = accounts.value.map(a => a.name).filter(Boolean);
                return [...new Set(names)].sort();
            });

            const filteredAccounts = computed(() => {
                return accounts.value.filter(a => {
                    const matchesSearch = !searchQuery.value ||
                        a.name?.toLowerCase().includes(searchQuery.value.toLowerCase()) ||
                        a.id?.toLowerCase().includes(searchQuery.value.toLowerCase());
                    const matchesChannel = channelFilter.value === 'all' || a.name === channelFilter.value;
                    return matchesSearch && matchesChannel;
                });
            });

            const openModal = (mode, acc = null) => {
                if (mode === 'add') {
                    editingId.value = null;
                    newAcc.value = {
                        type: 'doubao', name: '', token: '', remark: '', apiKey: '', baseUrl: '', weight: 1,
                        webId: '', deviceId: '', userId: '', limitImage: 60, limitVideo: 0, limitMusic: 0,
                        isChat: true, isImage: true, isVideo: false, isMusic: false, skipHealthCheck: false,
                        models: '', mergePolicy: 'merge'
                    };
                    modal.value = {
                        show: true, titleCn: '添加渠道',
                        descCn: '安全地将新的原生或代理渠道加入调度池。'
                    };
                } else {
                    editingId.value = acc.id;
                    newAcc.value = { ...acc };
                    newAcc.value.webId = acc.webId || '';
                    newAcc.value.deviceId = acc.deviceId || '';
                    newAcc.value.userId = acc.userId || '';
                    newAcc.value.mergePolicy = acc.mergePolicy || 'merge';
                    modal.value = {
                        show: true, titleCn: '编辑渠道',
                        descCn: '调整渠道权重分配、额度限制及运行参数。'
                    };
                }
                refreshIcons();
            };

            const closeModal = () => { modal.value.show = false; };

            const submitAccount = async () => {
                if (newAcc.value.type === 'doubao' && !String(newAcc.value.token || '').trim()) {
                    showToast('操作失败', '请先填写 sessionid。', 'error');
                    return;
                }
                if (newAcc.value.type === 'openai' && !String(newAcc.value.apiKey || '').trim()) {
                    showToast('操作失败', '请先填写 API Key。', 'error');
                    return;
                }
                if (!newAcc.value.name || !String(newAcc.value.name).trim()) {
                    newAcc.value.name = getProviderName(newAcc.value.type);
                }
                loading.value = true;
                try {
                    let url = '/admin/accounts';
                    if (editingId.value) url = `/admin/accounts/${editingId.value}`;

                    const res = await fetch(url, {
                        method: 'POST',
                        headers: getHeaders(),
                        body: JSON.stringify(newAcc.value)
                    });
                    const data = await res.json();
                    if (!res.ok) throw new Error(data.msg || "操作失败");

                    closeModal();
                    await fetchData();
                    showToast('成功', editingId.value ? '已成功更新渠道配置。' : '渠道已加入调度池。', 'success');
                } catch (e) {
                    showToast('操作异常', e.message, 'error');
                } finally {
                    loading.value = false;
                }
            };

            const toggleAccount = async (acc) => {
                loading.value = true;
                try {
                    const res = await fetch(`/admin/accounts/${acc.id}`, {
                        method: 'POST',
                        headers: getHeaders(),
                        body: JSON.stringify({ enabled: !acc.enabled })
                    });
                    if (!res.ok) throw new Error("Toggle failed");
                    await fetchData();
                    showToast('状态更新', `已${!acc.enabled ? '启动' : '暂停'}渠道。`, 'success');
                } catch (e) {
                    showToast('操作失败', e.message, 'error');
                } finally {
                    loading.value = false;
                }
            };

            const resetAccount = async (id) => {
                loading.value = true;
                try {
                    const res = await fetch(`/admin/accounts/${id}`, {
                        method: 'POST',
                        headers: getHeaders(),
                        body: JSON.stringify({ usageChat: 0, usageImage: 0, usageVideo: 0, usageMusic: 0, totalTokens: 0 })
                    });
                    if (!res.ok) throw new Error("Reset failed");
                    await fetchData();
                    showToast('计数重置', '该渠道今日消耗数据已清空。', 'success');
                } catch (e) {
                    showToast('操作失败', e.message, 'error');
                } finally {
                    loading.value = false;
                }
            };

            const deleteAccount = async (id) => {
                if (!confirm("确定要移除该账号吗？")) return;
                loading.value = true;
                try {
                    const res = await fetch(`/admin/accounts/${id}`, { method: 'DELETE', headers: getHeaders() });
                    const data = await res.json();
                    if (!res.ok) throw new Error(data.msg || '删除失败');
                    await fetchData();
                    showToast('移除成功', '账号已从系统中彻底删除。', 'success');
                } catch (e) {
                    showToast('删除失败', e.message, 'error');
                } finally {
                    loading.value = false;
                }
            };

            const toggleChannelGroup = async (name, enabled) => {
                if (!confirm(`确定要批量${enabled ? '启动' : '暂停'}【${name}】下的所有 API Key 吗？`)) return;
                loading.value = true;
                try {
                    const res = await fetch(`/admin/channels/${encodeURIComponent(name)}/toggle`, {
                        method: 'POST',
                        headers: getHeaders(),
                        body: JSON.stringify({ enabled })
                    });
                    if (!res.ok) throw new Error("Toggle group failed");
                    await fetchData();
                    showToast('批量操作完成', `已${enabled ? '启动' : '暂停'}渠道【${name}】。`, 'success');
                } catch (e) {
                    showToast('操作失败', e.message, 'error');
                } finally {
                    loading.value = false;
                }
            };

            const deleteChannelGroup = async (name) => {
                if (!confirm(`⚠️ 危险操作：确实要彻底注销【${name}】渠道及其下的所有 API Key 吗？此操作不可逆！`)) return;
                loading.value = true;
                try {
                    const res = await fetch(`/admin/channels/${encodeURIComponent(name)}`, {
                        method: 'DELETE',
                        headers: getHeaders()
                    });
                    if (!res.ok) throw new Error("Delete group failed");
                    channelFilter.value = 'all';
                    await fetchData();
                    showToast('批量移除成功', `渠道【${name}】已整体移除。`, 'success');
                } catch (e) {
                    showToast('操作失败', e.message, 'error');
                } finally {
                    loading.value = false;
                }
            };

            const statusStyle = (status) => {
                switch (status) {
                    case 'idle': return 'bg-accent/10 text-accent';
                    case 'busy': return 'bg-primary/10 text-primary';
                    case 'cooldown': return 'bg-warning/10 text-warning';
                    default: return 'bg-slate-500/10 text-slate-500';
                }
            };

            const getStatusCn = (status) => {
                const dict = { idle: '空闲', busy: '繁忙', cooldown: '冷却中' };
                return dict[status] || '未知';
            };

            const getProviderName = (type) => {
                const p = providers.value.find(x => x.id === type);
                if (p) return p.name;
                if (type === 'doubao') return '豆包';
                if (type === 'jimeng') return '即梦';
                if (type === 'miaoxiang') return '抖音妙响';
                if (type === 'openai') return 'OpenAI';
                return type || '未知';
            };

            // --- 浏览器账号 (Browser Accounts) 逻辑 ---
            const browserSearchQuery = ref('');
            const probingAccountIds = ref([]);
            const isProbing = (acc) => probingAccountIds.value.includes(acc.id);

            const filteredBrowserAccounts = computed(() => {
                return browserAccounts.value.filter(a => {
                    const keyword = (browserSearchQuery.value || '').toLowerCase();
                    if (!keyword) return true;
                    return [a.name, a.remark, a.browserProfileId, a.browserUserDataDir, a.id]
                        .filter(Boolean)
                        .some(value => String(value).toLowerCase().includes(keyword));
                });
            });

            const browserEnabledCount = computed(() => browserAccounts.value.filter(acc => acc.enabled).length);
            const browserLoginLikelyCount = computed(() => browserAccounts.value.filter(acc => acc.lastProbeResult?.isLoginLikely).length);

            const editingBrowserId = ref(null);
            const defaultBrowserAccountForm = () => ({
                name: '', remark: '', targetUrl: '', enableProbe: true, browserType: 'chromium',
                browserExecutablePath: '', browserUserDataDir: '', enabled: false
            });
            const browserAccountForm = ref(defaultBrowserAccountForm());
            const browserModal = ref({ show: false, titleCn: '', descCn: '' });
            const browserFingerprintModal = ref({
                show: false, title: '', sessionid: '', seed: '', webId: '', deviceId: '', profileDir: '', browserPath: '',
                cookieSummaries: { ttwid: '', sidGuard: '', uidTt: '' }, localStorageKeys: [], sessionStorageKeys: [], items: []
            });

            const openBrowserModal = (mode, acc = null) => {
                if (mode === 'add') {
                    editingBrowserId.value = null;
                    browserAccountForm.value = defaultBrowserAccountForm();
                    browserModal.value = {
                        show: true, titleCn: '新增浏览器账号',
                        descCn: '创建一个持久化 userDataDir，后续用真实浏览器手动登录豆包或妙响等平台。'
                    };
                } else {
                    editingBrowserId.value = acc.id;
                    browserAccountForm.value = {
                        name: acc.name || '', remark: acc.remark || '', targetUrl: acc.targetUrl || '',
                        enableProbe: acc.enableProbe !== false, browserType: acc.browserType || 'chromium',
                        browserExecutablePath: acc.browserExecutablePath || '', browserUserDataDir: acc.browserUserDataDir || '',
                        enabled: !!acc.enabled
                    };
                    browserModal.value = {
                        show: true, titleCn: '编辑浏览器账号', descCn: '调整目标网址、探活设置、档案目录和浏览器路径。'
                    };
                }
                refreshIcons();
            };

            const closeBrowserModal = () => { browserModal.value.show = false; };

            const submitBrowserAccount = async () => {
                if (!browserAccountForm.value.name || !String(browserAccountForm.value.name).trim()) {
                    showToast('保存失败', '请先填写账号名称。', 'error');
                    return;
                }
                loading.value = true;
                try {
                    let url = '/admin/browser-accounts';
                    if (editingBrowserId.value) url = `/admin/browser-accounts/${editingBrowserId.value}`;
                    const res = await fetch(url, {
                        method: 'POST',
                        headers: getHeaders(),
                        body: JSON.stringify(browserAccountForm.value)
                    });
                    const data = await res.json();
                    if (!res.ok) throw new Error(data.msg || '操作失败');
                    closeBrowserModal();
                    await fetchData();
                    showToast('保存成功', editingBrowserId.value ? '浏览器账号已更新。' : '浏览器账号已创建。', 'success');
                } catch (e) {
                    showToast('保存失败', e.message, 'error');
                } finally {
                    loading.value = false;
                }
            };

            const openBrowserLogin = async (acc) => {
                loading.value = true;
                try {
                    const res = await fetch(`/admin/browser-accounts/${acc.id}/open`, {
                        method: 'POST',
                        headers: getHeaders()
                    });
                    const data = await res.json();
                    if (!res.ok) throw new Error(data.msg || '打开浏览器失败');
                    showToast('浏览器已打开', '请在弹出的浏览器中手动登录豆包，完成后回后台刷新状态。', 'success');
                    await fetchData();
                } catch (e) {
                    showToast('打开失败', e.message, 'error');
                } finally {
                    loading.value = false;
                }
            };

            const syncBrowserState = async (acc) => {
                loading.value = true;
                try {
                    const res = await fetch(`/admin/browser-accounts/${acc.id}/sync-state`, {
                        method: 'POST',
                        headers: getHeaders()
                    });
                    const data = await res.json();
                    if (!res.ok) throw new Error(data.msg || '刷新状态失败');
                    if (data.data) {
                        const index = browserAccounts.value.findIndex(a => a.id === acc.id);
                        if (index !== -1) {
                            browserAccounts.value[index] = data.data;
                        }
                    }
                    await fetchData();
                    const synced = Number(data.data?.syncedChannelCount || 0);
                    showToast('登录态已获取', synced > 0 ? `已更新 sessionid 并自动同步至 ${synced} 个关联渠道。` : '已手动从浏览器档案读取 sessionid、存储与指纹摘要。', 'success');
                } catch (e) {
                    showToast('同步失败', e.message, 'error');
                } finally {
                    loading.value = false;
                }
            };

            const addBrowserStateToChannel = async (acc) => {
                loading.value = true;
                try {
                    const res = await fetch(`/admin/browser-accounts/${acc.id}/fingerprint`, {
                        headers: getHeaders()
                    });
                    const data = await res.json();
                    if (!res.ok) throw new Error(data.msg || '读取浏览器登录态失败');
                    const sessionid = String(data.data?.sessionid || '').trim();
                    if (!sessionid) throw new Error('当前浏览器账号还没有可用的 sessionid，请先点击“获取登录态”');

                    // 智能识别渠道类型 (豆包 / 抖音妙响 / 即梦)
                    const target = String(acc.targetUrl || '').toLowerCase();
                    const name = String(acc.name || '').toLowerCase();
                    const remark = String(acc.remark || '').toLowerCase();

                    let channelType = 'doubao';
                    let isChat = true;
                    let isImage = true;
                    let isVideo = false;
                    let isMusic = false;
                    let defaultModels = '';
                    let defaultLimitMusic = 0;
                    let defaultLimitChat = -1;
                    let defaultLimitImage = 60;
                    let defaultLimitVideo = 0;

                    if (target.includes('music.douyin.com') || target.includes('miaoxiang') || name.includes('妙响') || name.includes('音乐') || remark.includes('妙响') || remark.includes('音乐')) {
                        channelType = 'douyin-miaoxiang';
                        isChat = false;
                        isImage = false;
                        isVideo = false;
                        isMusic = true;
                        defaultLimitChat = 0;
                        defaultLimitImage = 0;
                        defaultLimitVideo = 0;
                        defaultLimitMusic = 100;
                        defaultModels = 'Sway i5.0, SeedMusic i4.0, TemPolor i3.5, Sodance v3.0, MiniMax v2.6, TemPolor v4.1a, 音潮 v3.0, SeedMusic v1.0 preview, TemPolor v4.0, Sway v5.5';
                    } else if (target.includes('jimeng') || target.includes('jianying') || name.includes('即梦') || remark.includes('即梦')) {
                        channelType = 'jimeng';
                        isChat = false;
                        isImage = true;
                        isVideo = true;
                        isMusic = false;
                        defaultLimitChat = 0;
                        defaultLimitImage = 60;
                        defaultLimitVideo = 20;
                        defaultLimitMusic = 0;
                        defaultModels = 'jimeng-2.1, jimeng-3.0, jimeng-video-2.0';
                    } else {
                        defaultModels = 'doubao-pro-4k, doubao-lite-4k, doubao-image';
                    }

                    const nextWebId = String(data.data?.webId || acc.webId || '').trim();
                    const nextDeviceId = String(data.data?.deviceId || acc.deviceId || '').trim();
                    const nextUserId = String(data.data?.userId || acc.userId || '').trim();
                    const existingLinked = accounts.value.find(a =>
                        a.sourceBrowserAccountId === acc.id ||
                        ((a.name || '').trim() === (acc.name || '').trim() && (a.remark || '').trim() === (acc.remark || '').trim())
                    );

                    const endpoint = existingLinked ? `/admin/accounts/${existingLinked.id}` : '/admin/accounts';
                    const bodyPayload = existingLinked
                        ? {
                            token: sessionid,
                            webId: nextWebId,
                            deviceId: nextDeviceId,
                            userId: nextUserId,
                            sourceBrowserAccountId: acc.id,
                            cooldownUntil: 0,
                            cooldownReason: ''
                        }
                        : {
                            type: channelType,
                            name: acc.name || '',
                            token: sessionid,
                            remark: acc.remark || '',
                            sourceBrowserAccountId: acc.id,
                            weight: 1,
                            webId: nextWebId,
                            deviceId: nextDeviceId,
                            userId: nextUserId,
                            limitChat: Number(acc.limitChat ?? defaultLimitChat),
                            limitImage: Number(acc.limitImage ?? defaultLimitImage),
                            limitVideo: Number(acc.limitVideo ?? defaultLimitVideo),
                            limitMusic: Number(acc.limitMusic ?? defaultLimitMusic),
                            isChat,
                            isImage,
                            isVideo,
                            isMusic,
                            skipHealthCheck: false,
                            models: defaultModels,
                            mergePolicy: 'merge'
                        };

                    const createRes = await fetch(endpoint, {
                        method: 'POST',
                        headers: getHeaders(),
                        body: JSON.stringify(bodyPayload)
                    });
                    const createData = await createRes.json();
                    if (!createRes.ok) throw new Error(createData.msg || (existingLinked ? '更新渠道失败' : '添加渠道失败'));
                    showToast(existingLinked ? '更新成功' : '添加成功', existingLinked ? `已将最新 sessionid 同步更新到渠道 [${existingLinked.name}]` : `已将 ${acc.name || '浏览器账号'} 成功添加到 [${channelType}] 渠道`, 'success');
                    await fetchData();
                } catch (e) {
                    showToast('操作失败', e.message, 'error');
                } finally {
                    loading.value = false;
                }
            };

            const probeBrowserAccount = async (acc) => {
                if (probingAccountIds.value.includes(acc.id)) return;
                probingAccountIds.value.push(acc.id);
                loading.value = true;
                try {
                    const res = await fetch(`/admin/browser-accounts/${acc.id}/probe`, {
                        method: 'POST',
                        headers: getHeaders()
                    });
                    const data = await res.json();
                    if (!res.ok) {
                        if (data.data) {
                            const index = browserAccounts.value.findIndex(a => a.id === acc.id);
                            if (index !== -1) browserAccounts.value[index] = data.data;
                        }
                        throw new Error(data.msg || '探活失败');
                    }
                    if (data.data) {
                        const index = browserAccounts.value.findIndex(a => a.id === acc.id);
                        if (index !== -1) browserAccounts.value[index] = data.data;
                    }
                    await fetchData();
                    const synced = Number(data.data?.syncedChannelCount || 0);
                    const baseMsg = data.data?.lastProbeResult?.responseSummary || (data.data?.lastProbeResult?.isLoginLikely ? 'chat 探活正常。' : 'chat 探活未通过，请查看结果摘要。');
                    showToast('探活完成', synced > 0 ? `${baseMsg}（已自动同步至 ${synced} 个关联渠道）` : baseMsg, 'success');
                } catch (e) {
                    showToast('探活失败', e.message, 'error');
                } finally {
                    probingAccountIds.value = probingAccountIds.value.filter(id => id !== acc.id);
                    loading.value = false;
                }
            };

            const viewBrowserFingerprint = async (acc) => {
                loading.value = true;
                try {
                    const res = await fetch(`/admin/browser-accounts/${acc.id}/fingerprint`, {
                        headers: getHeaders()
                    });
                    const data = await res.json();
                    if (!res.ok) throw new Error(data.msg || '加载指纹详情失败');
                    browserFingerprintModal.value = {
                        show: true,
                        title: `${acc.name || '浏览器账号'} 指纹详情`,
                        sessionid: data.data?.sessionid || '',
                        seed: data.data?.browserFingerprintSeed || '',
                        webId: data.data?.webId || '',
                        deviceId: data.data?.deviceId || '',
                        profileDir: data.data?.browserUserDataDir || '',
                        browserPath: data.data?.browserExecutablePath || '',
                        cookieSummaries: data.data?.cookieSummaries || { ttwid: '', sidGuard: '', uidTt: '' },
                        localStorageKeys: Array.isArray(data.data?.localStorageKeys) ? data.data.localStorageKeys : [],
                        sessionStorageKeys: Array.isArray(data.data?.sessionStorageKeys) ? data.data.sessionStorageKeys : [],
                        items: Array.isArray(data.data?.fingerprintSupport) ? data.data.fingerprintSupport : []
                    };
                } catch (e) {
                    showToast('加载失败', e.message, 'error');
                } finally {
                    loading.value = false;
                }
            };

            const closeBrowserFingerprintModal = () => {
                browserFingerprintModal.value = {
                    show: false, title: '', sessionid: '', seed: '', webId: '', deviceId: '', profileDir: '', browserPath: '',
                    cookieSummaries: { ttwid: '', sidGuard: '', uidTt: '' }, localStorageKeys: [], sessionStorageKeys: [], items: []
                };
            };

            const toggleBrowserAccount = async (acc) => {
                loading.value = true;
                try {
                    const res = await fetch(`/admin/browser-accounts/${acc.id}`, {
                        method: 'POST',
                        headers: getHeaders(),
                        body: JSON.stringify({ enabled: !acc.enabled })
                    });
                    const data = await res.json();
                    if (!res.ok) throw new Error(data.msg || '状态更新失败');
                    await fetchData();
                    showToast('状态已更新', `浏览器账号已${!acc.enabled ? '启用' : '停用'}。`, 'success');
                } catch (e) {
                    showToast('操作失败', e.message, 'error');
                } finally {
                    loading.value = false;
                }
            };

            const deleteBrowserAccount = async (id) => {
                if (!confirm('确定删除该浏览器账号及其档案目录吗？此操作不可逆。')) return;
                loading.value = true;
                try {
                    const res = await fetch(`/admin/browser-accounts/${id}/delete`, {
                        method: 'POST',
                        headers: getHeaders()
                    });
                    const data = await res.json();
                    if (!res.ok) throw new Error(data.msg || '删除失败');
                    await fetchData();
                    showToast('删除成功', '浏览器账号与档案清理请求已完成。', 'success');
                } catch (e) {
                    showToast('删除失败', e.message, 'error');
                } finally {
                    loading.value = false;
                }
            };

            const formatDateTime = (value) => {
                if (!value) return '尚未执行';
                const date = new Date(value);
                if (Number.isNaN(date.getTime())) return '尚未执行';
                return date.toLocaleString('zh-CN', { hour12: false });
            };

            const probeStatusStyle = (acc) => {
                if (probingAccountIds.value.includes(acc.id)) return 'bg-indigo-500/10 text-indigo-500 animate-pulse';
                if (acc.lastProbeError) return 'bg-danger/10 text-danger';
                if (acc.lastProbeResult?.isLoginLikely) return 'bg-accent/10 text-accent';
                if (acc.lastProbeAt) return 'bg-warning/10 text-warning';
                if (acc.lastSyncAt) return 'bg-slate-500/10 text-slate-500';
                return 'bg-slate-500/10 text-slate-500';
            };

            const probeStatusText = (acc) => {
                if (probingAccountIds.value.includes(acc.id)) return '探活中...';
                if (acc.lastProbeError) return '探活失败';
                if (acc.lastProbeResult?.isLoginLikely) return '探活正常';
                if (acc.lastProbeAt) return '探活未通过';
                if (acc.lastSyncAt) return '已同步待探活';
                return '未探活';
            };

            // --- 模型管理 (Models) 逻辑 ---
            const modelSearchQuery = ref('');
            const modelEnabledFilter = ref('all');
            const modelProviderFilter = ref('all');
            const modelModal = ref({ show: false, isEdit: false, isJimeng: false });
            const currentModel = ref({ 
                id: '', backendModel: '', type: 'chat', owned_by: '', enabled: true, object: 'model',
                description: '', mappings: { cn: '', us: '', asia: '' },
                defaultParams: { studioCreationModel: '', supportBGM: false }
            });
            const originalModelId = ref('');

            // 动态联动：根据渠道类型过滤“支持模型”下拉列表
            const filteredAvailableModels = computed(() => {
                const type = newAcc.value.type;
                const provider = providers.value.find(p => p.id === type);
                const defaultList = provider?.defaultModels || [];
                
                let allModels = [...models.value];
                if (type === 'jimeng') {
                    allModels = jimengModels.value.map(jm => ({
                        id: jm.id,
                        backendModel: jm.id,
                        type: jm.type || 'image',
                        owned_by: '即梦'
                    }));
                }
                
                return allModels.filter(m => {
                    const idStr = m.id || '';
                    const backendStr = m.backendModel || idStr;
                    if (defaultList.length > 0) {
                        const isMatch = defaultList.some(dm => 
                            dm.toLowerCase() === idStr.toLowerCase() || 
                            dm.toLowerCase() === backendStr.toLowerCase()
                        );
                        if (isMatch) return true;
                    }
                    if (type === 'doubao' && (m.owned_by?.includes('豆包') || m.owned_by?.includes('doubao'))) return true;
                    if ((type === 'douyin-miaoxiang' || type === 'miaoxiang') && (m.owned_by?.includes('miaoxiang') || m.owned_by?.includes('妙响') || m.owned_by?.includes('douyin-miaoxiang'))) return true;
                    if (type === 'jimeng' && (m.owned_by?.includes('即梦') || m.owned_by?.includes('jimeng'))) return true;
                    if (type === 'openai' && (m.owned_by?.includes('openai') || m.owned_by?.includes('OpenAI'))) return true;
                    return false;
                });
            });

            // 结合渠道 Tabs 和状态过滤模型列表
            const filteredModels = computed(() => {
                let list = [];
                if (modelProviderFilter.value === 'jimeng') {
                    list = jimengModels.value.map(jm => ({
                        id: jm.id,
                        type: jm.type || 'image',
                        enabled: jm.enabled,
                        description: jm.description,
                        mappings: jm.mappings || { cn: '', us: '', asia: '' },
                        isJimeng: true,
                        owned_by: '即梦'
                    }));
                } else if (modelProviderFilter.value === 'all') {
                    const std = models.value.map(m => ({ ...m, isJimeng: false }));
                    const jm = jimengModels.value.map(m => ({
                        id: m.id,
                        type: m.type || 'image',
                        enabled: m.enabled,
                        description: m.description,
                        mappings: m.mappings || { cn: '', us: '', asia: '' },
                        isJimeng: true,
                        owned_by: '即梦'
                    }));
                    list = [...std, ...jm];
                } else {
                    const providerId = modelProviderFilter.value;
                    const provider = providers.value.find(p => p.id === providerId);
                    const defaultList = provider?.defaultModels || [];
                    list = models.value.filter(m => {
                        if (defaultList.length > 0) {
                            if (defaultList.some(dm => dm.toLowerCase() === m.id.toLowerCase() || dm.toLowerCase() === (m.backendModel || '').toLowerCase())) return true;
                        }
                        if (m.owned_by && m.owned_by.toLowerCase().includes(providerId.toLowerCase())) return true;
                        return false;
                    }).map(m => ({ ...m, isJimeng: false }));
                }

                return list.filter(m => {
                    const matchesSearch = !modelSearchQuery.value || m.id.toLowerCase().includes(modelSearchQuery.value.toLowerCase());
                    const matchesStatus = modelEnabledFilter.value === 'all' ||
                        (modelEnabledFilter.value === 'enabled' && m.enabled) ||
                        (modelEnabledFilter.value === 'disabled' && !m.enabled);
                    return matchesSearch && matchesStatus;
                });
            });

            const getModelTypeBadgeClass = (type) => {
                switch (type) {
                    case 'chat': return 'bg-indigo-500/10 text-indigo-500 border-indigo-500/20';
                    case 'image': return 'bg-emerald-500/10 text-emerald-500 border-emerald-500/20';
                    case 'video': return 'bg-amber-500/10 text-amber-500 border-amber-500/20';
                    case 'music': return 'bg-purple-500/10 text-purple-500 border-purple-500/20';
                    default: return 'bg-slate-500/10 text-slate-500 border-slate-500/20';
                }
            };

            const getModelTypeName = (type) => {
                switch (type) {
                    case 'chat': return '💬 对话';
                    case 'image': return '🎨 绘画';
                    case 'video': return '🎬 视频';
                    case 'music': return '🎵 音乐';
                    default: return type || '通用';
                }
            };

            const openModelModal = (mode, m = null) => {
                modelModal.value.show = true;
                modelModal.value.isEdit = mode === 'edit';
                const isJimeng = (m && m.isJimeng) || modelProviderFilter.value === 'jimeng';
                modelModal.value.isJimeng = isJimeng;
                originalModelId.value = m ? m.id : '';
                if (m) {
                    currentModel.value = { 
                        ...m, 
                        mappings: m.mappings ? { ...m.mappings } : { cn: '', us: '', asia: '' },
                        defaultParams: {
                            studioCreationModel: m.defaultParams?.studioCreationModel ?? '',
                            supportBGM: Boolean(m.defaultParams?.supportBGM)
                        }
                    };
                } else {
                    const isMiaoxiangTab = modelProviderFilter.value === 'miaoxiang';
                    currentModel.value = { 
                        id: '', backendModel: '', type: isJimeng ? 'image' : (isMiaoxiangTab ? 'music' : 'chat'), 
                        owned_by: isJimeng ? '即梦' : (isMiaoxiangTab ? 'douyin-miaoxiang' : (modelProviderFilter.value !== 'all' ? modelProviderFilter.value : 'doubao')), 
                        enabled: true, object: 'model', description: '',
                        mappings: { cn: '', us: '', asia: '' },
                        defaultParams: { studioCreationModel: '', supportBGM: false }
                    };
                }
                refreshIcons();
            };

            const saveModel = async () => {
                try {
                    const isJimeng = modelModal.value.isJimeng;
                    const url = isJimeng 
                        ? `/admin/jimeng-models${modelModal.value.isEdit && originalModelId.value ? '?oldId=' + encodeURIComponent(originalModelId.value) : ''}`
                        : `/admin/models${modelModal.value.isEdit && originalModelId.value ? '?oldId=' + encodeURIComponent(originalModelId.value) : ''}`;
                    
                    const payload = { ...currentModel.value };
                    if (!isJimeng) {
                        const rawModelNum = Number(payload.defaultParams?.studioCreationModel);
                        if (payload.type === 'music' && Number.isInteger(rawModelNum) && rawModelNum > 0) {
                            payload.defaultParams = {
                                studioCreationModel: rawModelNum,
                                supportBGM: Boolean(payload.defaultParams?.supportBGM)
                            };
                        } else {
                            delete payload.defaultParams;
                        }
                    }

                    const res = await fetch(url, {
                        method: 'POST',
                        headers: getHeaders(),
                        body: JSON.stringify(payload)
                    });
                    if (res.ok) {
                        showToast('保存成功', '模型配置已更新。', 'success');
                        modelModal.value.show = false;
                        fetchData();
                    } else {
                        let errMsg = `HTTP ${res.status}`;
                        try { const errBody = await res.json(); errMsg = errBody.msg || errBody.message || errMsg; } catch { }
                        showToast('保存失败', errMsg, 'error');
                    }
                } catch (e) { showToast('保存失败', e.message, 'error'); }
            };

            const deleteModel = async (m) => {
                const id = typeof m === 'string' ? m : m.id;
                const isJimeng = typeof m === 'object' && m.isJimeng;
                if (!confirm(`确定删除模型【${id}】吗？`)) return;
                try {
                    const url = isJimeng ? `/admin/jimeng-models/${encodeURIComponent(id)}` : `/admin/models/${encodeURIComponent(id)}`;
                    const res = await fetch(url, { method: 'DELETE', headers: getHeaders() });
                    if (res.ok) {
                        showToast('删除成功', '模型已移除。', 'success');
                        fetchData();
                    }
                } catch (e) { showToast('删除失败', e.message, 'error'); }
            };

            const toggleModelEnabled = async (m) => {
                loading.value = true;
                try {
                    const res = await fetch('/admin/models', {
                        method: 'POST',
                        headers: getHeaders(),
                        body: JSON.stringify({ ...m, enabled: !m.enabled })
                    });
                    if (res.ok) {
                        showToast('状态更新', `已${!m.enabled ? '启用' : '禁用'}模型。`, 'success');
                        fetchData();
                    }
                } catch (e) { showToast('操作失败', e.message, 'error'); }
                finally { loading.value = false; }
            };

            // --- 即梦模型 (Jimeng Models) 逻辑 ---
            const jimengModelSearchQuery = ref('');
            const jimengModelEnabledFilter = ref('all');
            const jimengModelModal = ref({ show: false, isEdit: false });
            const currentJimengModel = ref({ id: '', type: 'image', enabled: true, mappings: { cn: '', us: '', asia: '' }, description: '', object: 'model' });
            const originalJimengModelId = ref('');

            const filteredJimengModels = computed(() => {
                return jimengModels.value.filter(m => {
                    const matchesSearch = !jimengModelSearchQuery.value || m.id.toLowerCase().includes(jimengModelSearchQuery.value.toLowerCase());
                    const matchesStatus = jimengModelEnabledFilter.value === 'all' ||
                        (jimengModelEnabledFilter.value === 'enabled' && m.enabled) ||
                        (jimengModelEnabledFilter.value === 'disabled' && !m.enabled);
                    return matchesSearch && matchesStatus;
                });
            });

            const openJimengModelModal = (mode, m = null) => {
                jimengModelModal.value.show = true;
                jimengModelModal.value.isEdit = mode === 'edit';
                originalJimengModelId.value = m ? m.id : '';
                if (m) currentJimengModel.value = { ...m, mappings: m.mappings ? { ...m.mappings } : { cn: '', us: '', asia: '' } };
                else currentJimengModel.value = { id: '', type: 'image', enabled: true, mappings: { cn: '', us: '', asia: '' }, description: '', object: 'model' };
                refreshIcons();
            };

            const saveJimengModel = async () => {
                try {
                    const url = `/admin/jimeng-models${jimengModelModal.value.isEdit && originalJimengModelId.value ? '?oldId=' + encodeURIComponent(originalJimengModelId.value) : ''}`;
                    const res = await fetch(url, {
                        method: 'POST',
                        headers: getHeaders(),
                        body: JSON.stringify(currentJimengModel.value)
                    });
                    if (res.ok) {
                        showToast('保存成功', '即梦模型配置已更新。', 'success');
                        jimengModelModal.value.show = false;
                        fetchData();
                    } else {
                        let errMsg = `HTTP ${res.status}`;
                        try { const errBody = await res.json(); errMsg = errBody.msg || errBody.message || errMsg; } catch { }
                        showToast('保存失败', errMsg, 'error');
                    }
                } catch (e) { showToast('保存失败', e.message, 'error'); }
            };

            const deleteJimengModel = async (id) => {
                if (!confirm('确定删除该即梦模型吗？')) return;
                try {
                    const res = await fetch(`/admin/jimeng-models/${id}`, { method: 'DELETE', headers: getHeaders() });
                    if (res.ok) {
                        showToast('删除成功', '即梦模型已移除。', 'success');
                        fetchData();
                    }
                } catch (e) { showToast('删除失败', e.message, 'error'); }
            };

            const toggleJimengModelEnabled = async (m) => {
                loading.value = true;
                try {
                    const res = await fetch('/admin/jimeng-models', {
                        method: 'POST',
                        headers: getHeaders(),
                        body: JSON.stringify({ ...m, enabled: !m.enabled })
                    });
                    if (res.ok) {
                        showToast('状态更新', `已${!m.enabled ? '启用' : '禁用'}即梦模型。`, 'success');
                        fetchData();
                    }
                } catch (e) { showToast('操作失败', e.message, 'error'); }
                finally { loading.value = false; }
            };

            // --- 系统设置 (Settings) 与鉴权管理 (Auth) 逻辑 ---
            const passChange = ref('');
            const authInfo = ref({
                items: [],
                envKeyCount: 0,
                activeKeyCount: 0,
                allowDirectSession: true,
                envAllowDirectSession: true,
                hasAdminPassword: false,
                authMode: 'compat'
            });
            const newApiKeyName = ref('');
            const revealedKeyIds = ref({});
            const firstEnabledApiKey = computed(() => (authInfo.value.items || []).find(i => i.enabled !== false)?.key || '');
            const apiBaseUrl = computed(() => `${window.location.origin}/v1`);

            const maskApiKey = (key) => {
                if (!key) return '';
                if (key.length <= 14) return key;
                return `${key.slice(0, 8)}...${key.slice(-6)}`;
            };

            const toggleRevealKey = (id) => {
                revealedKeyIds.value = {
                    ...revealedKeyIds.value,
                    [id]: !revealedKeyIds.value[id]
                };
            };

            const copyText = async (text, successMsg = '已复制到剪贴板') => {
                if (!text) return;
                try {
                    if (navigator.clipboard && window.isSecureContext) {
                        await navigator.clipboard.writeText(text);
                    } else {
                        const textarea = document.createElement('textarea');
                        textarea.value = text;
                        textarea.style.position = 'fixed';
                        textarea.style.opacity = '0';
                        document.body.appendChild(textarea);
                        textarea.select();
                        document.execCommand('copy');
                        document.body.removeChild(textarea);
                    }
                    showToast('复制成功', successMsg, 'success');
                } catch (e) {
                    showToast('复制失败', '请手动选中文本复制。', 'error');
                }
            };

            const fetchAuthInfo = async () => {
                try {
                    const res = await fetch('/admin/api-keys', { headers: getHeaders() });
                    if (res.status === 401) {
                        logout();
                        return;
                    }
                    const json = await res.json();
                    if (json && json.data) {
                        authInfo.value = json.data;
                    }
                } catch (e) {
                    console.error('获取鉴权信息失败:', e);
                }
            };

            const createRandomApiKey = async () => {
                try {
                    const res = await fetch('/admin/api-keys', {
                        method: 'POST',
                        headers: getHeaders(),
                        body: JSON.stringify({ name: newApiKeyName.value })
                    });
                    const json = await res.json();
                    if (!res.ok || json.code !== 0) {
                        showToast('创建失败', json.msg || '无法生成 API Key', 'error');
                        return;
                    }
                    const createdItem = json.data?.item;
                    authInfo.value = {
                        items: json.data.items || [],
                        envKeyCount: json.data.envKeyCount || 0,
                        activeKeyCount: json.data.activeKeyCount || 0,
                        allowDirectSession: json.data.allowDirectSession !== false,
                        envAllowDirectSession: json.data.envAllowDirectSession !== false,
                        hasAdminPassword: Boolean(json.data.hasAdminPassword),
                        authMode: json.data.authMode || 'compat'
                    };
                    if (createdItem && createdItem.id) {
                        revealedKeyIds.value = { ...revealedKeyIds.value, [createdItem.id]: true };
                    }
                    newApiKeyName.value = '';
                    showToast('生成成功', '随机 API Key 已创建并立即生效。', 'success');
                } catch (e) {
                    showToast('创建失败', e.message || '网络异常', 'error');
                }
            };

            const toggleApiKeyEnabled = async (item) => {
                try {
                    const res = await fetch(`/admin/api-keys/${item.id}`, {
                        method: 'POST',
                        headers: getHeaders(),
                        body: JSON.stringify({ enabled: item.enabled === false })
                    });
                    const json = await res.json();
                    if (!res.ok || json.code !== 0) {
                        showToast('操作失败', json.msg || '更新状态失败', 'error');
                        return;
                    }
                    authInfo.value = {
                        items: json.data.items || [],
                        envKeyCount: json.data.envKeyCount || 0,
                        activeKeyCount: json.data.activeKeyCount || 0,
                        allowDirectSession: json.data.allowDirectSession !== false,
                        envAllowDirectSession: json.data.envAllowDirectSession !== false,
                        hasAdminPassword: Boolean(json.data.hasAdminPassword),
                        authMode: json.data.authMode || 'compat'
                    };
                    showToast('状态已更新', `${item.name} 已${item.enabled === false ? '启用' : '停用'}。`, 'success');
                } catch (e) {
                    showToast('操作失败', e.message || '网络异常', 'error');
                }
            };

            const regenerateApiKey = async (item) => {
                if (!confirm(`确定重置「${item.name}」的密钥吗？旧 Key 将立即失效。`)) return;
                try {
                    const res = await fetch(`/admin/api-keys/${item.id}`, {
                        method: 'POST',
                        headers: getHeaders(),
                        body: JSON.stringify({ regenerate: true })
                    });
                    const json = await res.json();
                    if (!res.ok || json.code !== 0) {
                        showToast('重置失败', json.msg || '无法轮换 API Key', 'error');
                        return;
                    }
                    authInfo.value = {
                        items: json.data.items || [],
                        envKeyCount: json.data.envKeyCount || 0,
                        activeKeyCount: json.data.activeKeyCount || 0,
                        allowDirectSession: json.data.allowDirectSession !== false,
                        envAllowDirectSession: json.data.envAllowDirectSession !== false,
                        hasAdminPassword: Boolean(json.data.hasAdminPassword),
                        authMode: json.data.authMode || 'compat'
                    };
                    revealedKeyIds.value = { ...revealedKeyIds.value, [item.id]: true };
                    showToast('重置成功', '已生成新的随机 API Key。', 'success');
                } catch (e) {
                    showToast('重置失败', e.message || '网络异常', 'error');
                }
            };

            const deleteApiKey = async (item) => {
                if (!confirm(`确定永久删除「${item.name}」吗？若没有其他启用 Key，系统将回到兼容免密模式。`)) return;
                try {
                    const res = await fetch(`/admin/api-keys/${item.id}`, {
                        method: 'DELETE',
                        headers: getHeaders()
                    });
                    const json = await res.json();
                    if (!res.ok || json.code !== 0) {
                        showToast('删除失败', json.msg || '无法删除 API Key', 'error');
                        return;
                    }
                    authInfo.value = json.data || authInfo.value;
                    showToast('删除成功', `${item.name} 已移除。`, 'success');
                } catch (e) {
                    showToast('删除失败', e.message || '网络异常', 'error');
                }
            };

            const saveAuthConfig = async () => {
                try {
                    const payload = {
                        allowDirectSession: authInfo.value.allowDirectSession !== false
                    };
                    if (passChange.value && passChange.value.trim()) {
                        payload.adminPassword = passChange.value.trim();
                    }
                    const res = await fetch('/admin/auth/config', {
                        method: 'POST',
                        headers: getHeaders(),
                        body: JSON.stringify(payload)
                    });
                    const json = await res.json();
                    if (res.ok && json.code === 0) {
                        if (payload.adminPassword) {
                            localStorage.setItem('admin_pass', payload.adminPassword);
                            passChange.value = '';
                        }
                        if (json.data) authInfo.value = json.data;
                        showToast('保存成功', '鉴权策略与后台密码已更新。', 'success');
                    } else {
                        showToast('保存失败', json.msg || '更新鉴权配置失败', 'error');
                    }
                } catch (e) {
                    showToast('保存失败', e.message || '网络异常', 'error');
                }
            };

            const seedreamModelOptions = computed(() => {
                const seen = new Set();
                return models.value
                    .filter(m => `${m.id || ''} ${m.backendModel || ''}`.toLowerCase().includes('seedream'))
                    .map(m => String(m.backendModel || m.id || '').trim())
                    .filter(value => {
                        if (!value || seen.has(value)) return false;
                        seen.add(value);
                        return true;
                    })
                    .map(value => ({ value, label: value }));
            });

            const saveSettings = async () => {
                const payload = { ...settings.value };
                delete payload.apiKeys;
                delete payload.apiKeyItems;
                delete payload.allowDirectSession;
                delete payload.adminPassword;
                try {
                    const res = await fetch('/admin/settings', {
                        method: 'POST',
                        headers: getHeaders(),
                        body: JSON.stringify(payload)
                    });
                    if (res.ok) {
                        showToast('配置成功', '全局系统行为已更新。', 'success');
                        fetchData();
                    }
                } catch (e) {
                    showToast('更新失败', '网络错误或系统无权。', 'error');
                }
            };

            const restartService = async () => {
                if (!confirm("确定要重启服务吗？此操作会导致服务短暂断开。")) return;
                try {
                    const res = await fetch('/admin/restart', {
                        method: 'POST',
                        headers: getHeaders()
                    });
                    if (res.ok) {
                        showToast('服务重启中', '服务端进程被终止并重启，稍后将自动刷新页面。', 'success');
                        setTimeout(() => {
                            window.location.reload();
                        }, 3000);
                    } else {
                        showToast('操作失败', '服务端拒绝了请求。', 'error');
                    }
                } catch (e) {
                    showToast('操作提示', '已发起重启操作（连接断开属正常现象）。', 'warning');
                    setTimeout(() => {
                        window.location.reload();
                    }, 3000);
                }
            };

            const resetAllUsage = async () => {
                if (!confirm('确定要重置所有账号的统计数据吗？')) return;
                await fetch('/admin/reset-all', { method: 'POST', headers: getHeaders() });
                fetchData();
                showToast('全部重置', '系统内所有消耗计数已归零。', 'success');
            };

            const clearLocalMedia = async () => {
                if (!confirm('确定要删除本地保存的图片、视频和异步任务记录吗？')) return;
                try {
                    const res = await fetch('/admin/media/clear', { method: 'POST', headers: getHeaders() });
                    if (!res.ok) throw new Error('Clear local media failed');
                    showToast('清理完成', '本地图片、视频和任务记录已清理。', 'success');
                } catch (e) {
                    showToast('清理失败', e.message, 'error');
                }
            };

            const addPolicy = () => {
                policies.value.push({ statusCode: 0, action: 'retry', description: '', applyTo: 'all' });
                refreshIcons();
            };

            const removePolicy = (idx) => {
                policies.value.splice(idx, 1);
            };

            const savePolicies = async () => {
                try {
                    const res = await fetch('/admin/policies', {
                        method: 'POST',
                        headers: getHeaders(),
                        body: JSON.stringify(policies.value)
                    });
                    if (res.ok) {
                        showToast('策略已保存', '响应码处理规则已更新。', 'success');
                        fetchData();
                    } else {
                        showToast('保存失败', '服务端拒绝了请求。', 'error');
                    }
                } catch (e) {
                    showToast('保存失败', '网络错误。', 'error');
                }
            };

            // --- 数据拉取入口 ---
            const fetchData = async () => {
                if (!authorized.value) return;
                loading.value = true;
                try {
                    const [
                        statsRes,
                        verRes,
                        accRes,
                        modRes,
                        browserRes,
                        jimengRes,
                        setRes,
                        polRes,
                        provRes,
                        authRes
                    ] = await Promise.all([
                        fetch('/admin/stats', { headers: getHeaders() }).then(r => r.json()),
                        fetch('/admin/version', { headers: getHeaders() }).then(r => r.json()).catch(() => ({ data: { version: version.value } })),
                        fetch('/admin/accounts', { headers: getHeaders() }).then(r => r.json()),
                        fetch('/admin/models', { headers: getHeaders() }).then(r => r.json()),
                        fetch('/admin/browser-accounts', { headers: getHeaders() }).then(r => r.json()).catch(() => ({ data: [] })),
                        fetch('/admin/jimeng-models', { headers: getHeaders() }).then(r => r.json()).catch(() => ({ data: [] })),
                        fetch('/admin/settings', { headers: getHeaders() }).then(r => r.json()).catch(() => ({ data: {} })),
                        fetch('/admin/policies', { headers: getHeaders() }).then(r => r.json()).catch(() => ({ data: [] })),
                        fetch('/admin/providers', { headers: getHeaders() }).then(r => r.json()).catch(() => ({ data: [] })),
                        fetch('/admin/api-keys', { headers: getHeaders() }).then(r => r.json()).catch(() => ({ data: null }))
                    ]);

                    stats.value = statsRes.data || stats.value;
                    version.value = (verRes.data && verRes.data.version) || version.value;
                    accounts.value = accRes.data || [];
                    models.value = modRes.data || [];
                    browserAccounts.value = browserRes.data || [];
                    jimengModels.value = jimengRes.data || [];
                    settings.value = {
                        ...settings.value,
                        ...(setRes.data || {}),
                        doubaoRequestMode: (setRes.data && setRes.data.doubaoRequestMode) || 'auto',
                        doubaoBrowserIdleCloseSeconds:
                            setRes.data && setRes.data.doubaoBrowserIdleCloseSeconds !== undefined && setRes.data.doubaoBrowserIdleCloseSeconds !== null
                                ? Number(setRes.data.doubaoBrowserIdleCloseSeconds)
                                : 60,
                        doubaoBrowserWindowMode:
                            setRes.data && ['offscreen', 'visible', 'headless'].includes(setRes.data.doubaoBrowserWindowMode)
                                ? setRes.data.doubaoBrowserWindowMode
                                : (setRes.data && setRes.data.doubaoBrowserHeadless === true ? 'headless' : 'offscreen'),
                    };
                    policies.value = polRes.data || [];
                    providers.value = provRes.data || [];
                    if (authRes && authRes.data) authInfo.value = authRes.data;

                    await generateTrendData();
                } catch (e) {
                    showToast('同步失败', '鉴权失效或服务器离线。', 'error');
                    if (e.message?.includes('401')) logout();
                } finally {
                    loading.value = false;
                    refreshIcons();
                }
            };

            // --- 生命周期初始化 ---
            onMounted(() => {
                // 读取 Hash 初始路由
                const hash = window.location.hash.replace('#', '');
                if (hash && navItems.some(i => i.id === hash)) {
                    activePage.value = hash;
                    if (hash === 'media-gallery') fetchMediaGallery();
                    if (hash === 'request-logs') fetchRequestLogs(1);
                }

                const savedPass = localStorage.getItem('admin_pass');
                if (savedPass) {
                    authorized.value = true;
                    fetchData();
                    if (activePage.value === 'media-gallery') fetchMediaGallery();
                } else {
                    refreshIcons();
                }

                if (localStorage.getItem('theme') === 'dark' || (!('theme' in localStorage) && window.matchMedia('(prefers-color-scheme: dark)').matches)) {
                    document.documentElement.classList.add('dark');
                    isDark.value = true;
                } else {
                    document.documentElement.classList.remove('dark');
                    isDark.value = false;
                }
                window.addEventListener('hashchange', () => {
                    const h = window.location.hash.replace('#', '');
                    if (h && navItems.some(i => i.id === h)) {
                        activePage.value = h;
                        if (h === 'media-gallery') fetchMediaGallery();
                        if (h === 'request-logs') fetchRequestLogs(1);
                        if (h === 'auth') fetchAuthInfo();
                    }
                });
                refreshIcons();
            });

                // --- 结构化请求日志 (Request Logs) 逻辑 ---
                const requestLogs = ref([]);
                const logSearchQuery = ref('');
                const logAccountFilter = ref('all');
                const logAccountOptions = ref([]);
                const logActionFilter = ref('all');
                const logStatusFilter = ref('all');
                const logFilteredStats = ref({ completed: 0, failed: 0, rateLimited: 0 });
                const requestLogsPagination = ref({ page: 1, pageSize: 20, totalPages: 1, total: 0 });
                const logDetailModal = ref({ show: false, data: null });
                let logSearchTimer = null;

                const fetchRequestLogs = async (page = 1) => {
                    try {
                        const params = new URLSearchParams({
                            page: String(page),
                            pageSize: '20',
                            keyword: logSearchQuery.value || '',
                            account: logAccountFilter.value || 'all',
                            action: logActionFilter.value || 'all',
                            status: logStatusFilter.value || 'all'
                        });
                        const res = await fetch(`/admin/request-logs?${params.toString()}`, { headers: getHeaders() });
                        const data = await res.json();
                        if (data.code === 0 && data.data) {
                            requestLogs.value = data.data.items || [];
                            if (Array.isArray(data.data.accounts)) {
                                logAccountOptions.value = data.data.accounts;
                            }
                            if (data.data.stats) {
                                logFilteredStats.value = data.data.stats;
                            }
                            requestLogsPagination.value = {
                                page: data.data.page,
                                pageSize: data.data.pageSize,
                                totalPages: data.data.totalPages,
                                total: data.data.total
                            };
                        }
                    } catch (e) {
                        console.error('加载请求日志失败:', e);
                    }
                };

                const onLogSearchInput = () => {
                    if (logSearchTimer) clearTimeout(logSearchTimer);
                    logSearchTimer = setTimeout(() => {
                        fetchRequestLogs(1);
                    }, 300);
                };

                const filterLogsByAccount = (log) => {
                    if (!log) return;
                    const key = log.accountKey || log.accountId || (log.tokenSummary ? `summary:${log.tokenSummary}` : 'all');
                    logAccountFilter.value = key;
                    fetchRequestLogs(1);
                };

                const resetLogFilters = () => {
                    logSearchQuery.value = '';
                    logAccountFilter.value = 'all';
                    logActionFilter.value = 'all';
                    logStatusFilter.value = 'all';
                    fetchRequestLogs(1);
                };

                const filteredRequestLogs = computed(() => requestLogs.value);

                const changeLogPage = (newPage) => {
                    if (newPage < 1 || newPage > requestLogsPagination.value.totalPages) return;
                    fetchRequestLogs(newPage);
                };

                const openLogDetailModal = (log) => {
                    logDetailModal.value = { show: true, data: log };
                    refreshIcons();
                };

                const closeLogDetailModal = () => {
                    logDetailModal.value = { show: false, data: null };
                };

                const clearRequestLogs = async () => {
                    if (!confirm('确定要清空所有已保存的结构化请求日志吗？')) return;
                    try {
                        const res = await fetch('/admin/request-logs', { method: 'DELETE', headers: getHeaders() });
                        if (res.ok) {
                            showToast('日志已清空', '所有结构化 API 请求日志已移除。', 'success');
                            fetchRequestLogs(1);
                        }
                    } catch (e) {
                        showToast('清空失败', e.message, 'error');
                    }
                };

                const isImageUrl = (url) => typeof url === 'string' && (/\.(png|jpe?g|gif|webp)(\?.*)?$/i.test(url) || url.startsWith('data:image/') || url.includes('byteimg.com') || url.includes('image.jpeg'));
                const isVideoUrl = (url) => typeof url === 'string' && (/\.(mp4|webm|mov)(\?.*)?$/i.test(url) || url.startsWith('data:video/'));
                const isAudioUrl = (url) => typeof url === 'string' && (/\.(mp3|wav|ogg|flac|aac)(\?.*)?$/i.test(url) || url.startsWith('data:audio/') || url.includes('mime_type=audio_mpeg') || url.includes('douyinvod.com'));

                const extractMediaFromText = (text) => {
                    if (!text || typeof text !== 'string') return [];
                    const mediaList = [];
                    const matches = text.match(/https?:\/\/[^\s\)\"\'\>]+/g) || [];
                    const seen = new Set();
                    for (let u of matches) {
                        const cleanUrl = u.replace(/[\)\"\'].*$/, '');
                        if (seen.has(cleanUrl)) continue;
                        seen.add(cleanUrl);
                        if (isAudioUrl(cleanUrl)) {
                            mediaList.push({ type: 'audio', url: cleanUrl });
                        } else if (isVideoUrl(cleanUrl)) {
                            mediaList.push({ type: 'video', url: cleanUrl });
                        } else if (isImageUrl(cleanUrl)) {
                            mediaList.push({ type: 'image', url: cleanUrl });
                        }
                    }
                    return mediaList;
                };

                const downloadMediaFile = async (url, filename = 'media') => {
                    if (!url) return;
                    try {
                        showToast('下载准备', '正在拉取文件数据...', 'info');
                        const response = await fetch(url, { referrerPolicy: 'no-referrer' });
                        if (!response.ok) throw new Error(`HTTP ${response.status}`);
                        const blob = await response.blob();
                        const blobUrl = URL.createObjectURL(blob);
                        const a = document.createElement('a');
                        a.href = blobUrl;
                        a.download = filename || 'download';
                        a.rel = 'noreferrer';
                        a.referrerPolicy = 'no-referrer';
                        document.body.appendChild(a);
                        a.click();
                        document.body.removeChild(a);
                        setTimeout(() => URL.revokeObjectURL(blobUrl), 10000);
                        showToast('下载成功', '文件已成功保存到本地。', 'success');
                    } catch (e) {
                        const a = document.createElement('a');
                        a.href = url;
                        a.target = '_blank';
                        a.rel = 'noreferrer';
                        a.referrerPolicy = 'no-referrer';
                        document.body.appendChild(a);
                        a.click();
                        document.body.removeChild(a);
                    }
                };

                const extractedMediaUrls = (log) => {
                    if (!log || !log.responseData) return [];
                    const urls = [];
                    const data = log.responseData;
                    if (Array.isArray(data.data)) {
                        data.data.forEach(item => {
                            if (item?.url) urls.push(item.url);
                            if (item?.b64_json) urls.push(`data:image/png;base64,${item.b64_json}`);
                        });
                    }
                    if (Array.isArray(data.choices)) {
                        data.choices.forEach(c => {
                            if (c.message?.images) c.message.images.forEach(u => urls.push(u));
                            if (c.message?.videos) c.message.videos.forEach(v => urls.push(v?.url || v));
                            if (c.message?.music) c.message.music.forEach(m => urls.push(m?.url || m));
                            const text = c.message?.content;
                            if (typeof text === 'string') {
                                const matches = text.match(/https?:\/\/[^\s\)\"\'\>]+/g) || [];
                                matches.forEach(u => urls.push(u.replace(/[\)\"\'].*$/, '')));
                            }
                        });
                    }
                    if (Array.isArray(data.media)) {
                        data.media.forEach(m => {
                            if (m?.local_url) urls.push(m.local_url);
                            else if (m?.url) urls.push(m.url);
                        });
                    }
                    if (data.url) urls.push(data.url);
                    return [...new Set(urls)].filter(u => isImageUrl(u) || isVideoUrl(u) || isAudioUrl(u));
                };

                // --- 异步生成媒体库 (Media Gallery) 逻辑 ---
                const mediaItems = ref([]);
                const mediaStats = ref({ totalCount: 0, totalSize: 0, imageCount: 0, videoCount: 0, musicCount: 0 });
                const mediaSearchQuery = ref('');
                const mediaTypeFilter = ref('all');
                const previewMediaModal = ref({ show: false, item: null });

                const fetchMediaGallery = async () => {
                    try {
                        const res = await fetch('/admin/media', { headers: getHeaders() });
                        const json = await res.json();
                        if (json.code === 0 && json.data) {
                            mediaItems.value = json.data.items || [];
                            mediaStats.value = json.data.stats || { totalCount: 0, totalSize: 0, imageCount: 0, videoCount: 0, musicCount: 0 };
                        }
                    } catch (e) {
                        console.error('加载媒体库失败:', e);
                    }
                };

                const filteredMediaItems = computed(() => {
                    let list = mediaItems.value;
                    if (mediaTypeFilter.value !== 'all') {
                        list = list.filter(item => item.type === mediaTypeFilter.value);
                    }
                    if (mediaSearchQuery.value.trim()) {
                        const q = mediaSearchQuery.value.trim().toLowerCase();
                        list = list.filter(item => 
                            (item.prompt && item.prompt.toLowerCase().includes(q)) ||
                            (item.filename && item.filename.toLowerCase().includes(q)) ||
                            (item.model && item.model.toLowerCase().includes(q))
                        );
                    }
                    return list;
                });

                const formatFileSize = (bytes) => {
                    if (!bytes || bytes <= 0) return '0 B';
                    const units = ['B', 'KB', 'MB', 'GB'];
                    let i = 0;
                    let size = bytes;
                    while (size >= 1024 && i < units.length - 1) {
                        size /= 1024;
                        i++;
                    }
                    return `${size.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
                };

                const openMediaModal = (item) => {
                    previewMediaModal.value = { show: true, item };
                    refreshIcons();
                };

                const closeMediaModal = () => {
                    previewMediaModal.value = { show: false, item: null };
                };

                const deleteSingleMedia = async (item) => {
                    if (!item) return;
                    if (!confirm(`确定要彻底删除该媒体文件【${item.filename}】吗？此操作无法撤销。`)) return;
                    try {
                        const res = await fetch(`/admin/media/${item.folder}/${encodeURIComponent(item.filename)}`, {
                            method: 'DELETE',
                            headers: getHeaders()
                        });
                        const json = await res.json();
                        if (json.code === 0) {
                            showToast('删除成功', `文件 ${item.filename} 已从磁盘删除。`, 'success');
                            fetchMediaGallery();
                        } else {
                            throw new Error(json.msg || '删除失败');
                        }
                    } catch (e) {
                        showToast('删除失败', e.message, 'error');
                    }
                };

                const clearAllMediaGallery = async () => {
                    if (!confirm('【高危操作】确定要一键清空所有异步生成的本地持久化图片、视频和音频吗？所有磁盘文件将被永久删除！')) return;
                    try {
                        const res = await fetch('/admin/media/clear', {
                            method: 'POST',
                            headers: getHeaders()
                        });
                        const json = await res.json();
                        if (json.code === 0) {
                            showToast('媒体库已清空', '所有本地生成的图片、视频及音频已被安全清理。', 'success');
                            fetchMediaGallery();
                        } else {
                            throw new Error(json.msg || '清空失败');
                        }
                    } catch (e) {
                        showToast('清空失败', e.message, 'error');
                    }
                };

                // --- 模型测试 Playground 逻辑 ---
                const playgroundConfig = ref({
                    apiKey: localStorage.getItem('admin_pass') || '',
                    baseUrl: window.location.origin
                });
                const selectedTestModel = ref(null);
                const testPrompt = ref('一只可爱的橘猫趴在窗台上晒太阳，窗外是手绘野花盛开的春天');
                const uploadedImages = ref([]);
                const testStatus = ref('idle');
                const testStatusText = ref('等待中');
                const testOutputLog = ref('');
                const testResultText = ref('');
                const testResultMedia = ref([]);
                const testGenerating = ref(false);
                const testDuration = ref(0);
                const collapsedCategories = ref({});

                const availableTestModels = computed(() => {
                    const all = [];
                    models.value.forEach(m => all.push({ id: m.id, type: m.type || 'chat', backendModel: m.backendModel }));
                    jimengModels.value.forEach(m => all.push({ id: m.id, type: m.type || 'image', backendModel: 'Jimeng ' + (m.type || 'image') }));
                    if (all.length === 0) {
                        return [
                            { id: 'doubao-image', type: 'image', backendModel: 'Seedream 4.5' },
                            { id: 'doubao-pro', type: 'chat', backendModel: 'Doubao Pro' },
                            { id: 'doubao', type: 'chat', backendModel: 'Doubao Chat' }
                        ];
                    }
                    return all;
                });

                const categorisedModels = computed(() => {
                    const cats = {
                        '图片生成 (Image)': availableTestModels.value.filter(m => m.type === 'image'),
                        '对话模型 (Chat)': availableTestModels.value.filter(m => m.type === 'chat'),
                        '视频生成 (Video)': availableTestModels.value.filter(m => m.type === 'video'),
                        '音乐生成 (Music)': availableTestModels.value.filter(m => m.type === 'music'),
                    };
                    const result = {};
                    for (const [k, v] of Object.entries(cats)) {
                        if (v.length > 0) result[k] = v;
                    }
                    return result;
                });

                const toggleCategoryCollapse = (catName) => {
                    collapsedCategories.value[catName] = !collapsedCategories.value[catName];
                };

                const getModelTagStyle = (type) => {
                    switch (type) {
                        case 'image': return 'bg-emerald-500/10 text-emerald-500';
                        case 'chat': return 'bg-indigo-500/10 text-indigo-500';
                        case 'video': return 'bg-orange-500/10 text-orange-500';
                        case 'music': return 'bg-pink-500/10 text-pink-500';
                        default: return 'bg-slate-500/10 text-slate-500';
                    }
                };

                const getModelTagLabel = (type) => {
                    const map = { image: '图片', chat: '对话', video: '视频', music: '音乐' };
                    return map[type] || '其他';
                };

                const selectTestModel = (m) => {
                    selectedTestModel.value = m;
                    testStatus.value = 'idle';
                    testStatusText.value = '就绪';
                    testOutputLog.value = `已选择模型 ${m.id} (${m.type})。点击生成按钮发起测试...`;
                    testResultMedia.value = [];
                    testResultText.value = '';
                };

                const getSubmitButtonText = () => {
                    if (!selectedTestModel.value) return '请先在左侧选择模型';
                    const type = selectedTestModel.value.type;
                    if (type === 'image') return '🎨 生成图片效果';
                    if (type === 'video') return '🎬 发起视频生成';
                    if (type === 'music') return '🎵 生成音乐创作';
                    return '💬 发送对话消息';
                };

                const fileInputRef = ref(null);
                const triggerFileInput = () => {
                    if (fileInputRef.value) fileInputRef.value.click();
                };

                const handleImageFiles = (e) => {
                    const files = e.target.files;
                    if (!files) return;
                    for (let i = 0; i < files.length; i++) {
                        const file = files[i];
                        if (!file.type.startsWith('image/')) continue;
                        const reader = new FileReader();
                        reader.onload = (evt) => {
                            uploadedImages.value.push(evt.target.result);
                        };
                        reader.readAsDataURL(file);
                    }
                    e.target.value = '';
                };

                const removeUploadedImage = (idx) => {
                    uploadedImages.value.splice(idx, 1);
                };

                const startModelTest = async () => {
                    if (!selectedTestModel.value || testGenerating.value) return;

                    const apiKey = playgroundConfig.value.apiKey || firstEnabledApiKey.value || localStorage.getItem('admin_pass') || '';
                    const baseUrl = playgroundConfig.value.baseUrl || window.location.origin;
                    const prompt = testPrompt.value.trim();

                    if (!prompt) {
                        showToast('提示', '请先输入提示词 Prompt。', 'error');
                        return;
                    }

                    testGenerating.value = true;
                    testStatus.value = 'running';
                    testStatusText.value = '生成中...';
                    testOutputLog.value = `[${new Date().toLocaleTimeString()}] 模型: ${selectedTestModel.value.id}\n[${new Date().toLocaleTimeString()}] 发起 API 请求中...\n`;
                    testResultMedia.value = [];
                    testResultText.value = '';

                    const startTime = Date.now();
                    try {
                        const modelType = selectedTestModel.value.type;
                        let endpoint = `${baseUrl}/v1/chat/completions`;
                        let bodyPayload = {};

                        if (modelType === 'image') {
                            endpoint = `${baseUrl}/v1/images/generations`;
                            bodyPayload = {
                                model: selectedTestModel.value.id,
                                prompt: prompt,
                                ratio: '1:1',
                                stream: false,
                                image: uploadedImages.value.length > 0 ? (uploadedImages.value.length === 1 ? uploadedImages.value[0] : uploadedImages.value) : undefined
                            };
                        } else if (modelType === 'video') {
                            endpoint = `${baseUrl}/v1/video/generations`;
                            bodyPayload = {
                                model: selectedTestModel.value.id,
                                prompt: prompt,
                                ratio: '16:9',
                                duration: 5,
                                stream: false,
                                image: uploadedImages.value.length > 0 ? (uploadedImages.value.length === 1 ? uploadedImages.value[0] : uploadedImages.value) : undefined
                            };
                        } else if (modelType === 'music') {
                            endpoint = `${baseUrl}/v1/music/generations`;
                            bodyPayload = {
                                model: selectedTestModel.value.id,
                                prompt: prompt,
                                stream: false
                            };
                        } else {
                            const messagesContent = uploadedImages.value.length > 0 ? [
                                { type: 'text', text: prompt },
                                ...uploadedImages.value.map(url => ({ type: 'image_url', image_url: { url } }))
                            ] : prompt;

                            bodyPayload = {
                                model: selectedTestModel.value.id,
                                messages: [{ role: 'user', content: messagesContent }],
                                stream: true
                            };
                        }

                        const res = await fetch(endpoint, {
                            method: 'POST',
                            headers: {
                                'Content-Type': 'application/json',
                                'Authorization': `Bearer ${apiKey}`
                            },
                            body: JSON.stringify(bodyPayload)
                        });

                        if (!res.ok) {
                            const errText = await res.text();
                            throw new Error(`HTTP ${res.status}: ${errText}`);
                        }

                        if (modelType === 'image') {
                            const result = await res.json();
                            const elapsed = ((Date.now() - startTime) / 1000).toFixed(2);
                            testDuration.value = Number(elapsed);
                            testOutputLog.value += `\n[${new Date().toLocaleTimeString()}] 请求成功，耗时 ${elapsed}s\n`;
                            
                            const mediaList = [];
                            if (Array.isArray(result.data)) {
                                result.data.forEach(item => {
                                    if (item.url) mediaList.push({ type: 'image', url: item.url });
                                    if (item.b64_json) mediaList.push({ type: 'image', url: `data:image/png;base64,${item.b64_json}` });
                                });
                            } else if (result.choices?.[0]?.message?.images) {
                                result.choices[0].message.images.forEach(u => mediaList.push({ type: 'image', url: u }));
                            }
                            testResultMedia.value = mediaList;
                            testStatus.value = 'done';
                            testStatusText.value = `完成 (${elapsed}s)`;
                        } else if (modelType === 'video' || modelType === 'music') {
                            const result = await res.json();
                            const elapsed = ((Date.now() - startTime) / 1000).toFixed(2);
                            testDuration.value = Number(elapsed);
                            testOutputLog.value += `\n[${new Date().toLocaleTimeString()}] 请求成功，耗时 ${elapsed}s\n`;

                            const mediaList = [];
                            if (modelType === 'video') {
                                if (result.choices?.[0]?.message?.videos) {
                                    result.choices[0].message.videos.forEach(v => mediaList.push({ type: 'video', url: v.url, cover: v.cover }));
                                } else if (Array.isArray(result.data)) {
                                    result.data.forEach(v => mediaList.push({ type: 'video', url: v.url }));
                                }
                            } else if (modelType === 'music') {
                                if (result.choices?.[0]?.message?.music) {
                                    result.choices[0].message.music.forEach(m => mediaList.push({ type: 'audio', url: m.url }));
                                } else if (Array.isArray(result.data)) {
                                    result.data.forEach(m => mediaList.push({ type: 'audio', url: m.url }));
                                }
                            }
                            testResultMedia.value = mediaList;
                            testStatus.value = 'done';
                            testStatusText.value = `生成完成 (${elapsed}s)`;
                        } else if (bodyPayload.stream) {
                            const reader = res.body.getReader();
                            const decoder = new TextDecoder();
                            let fullText = '';
                            let buffer = '';

                            while (true) {
                                const { done, value } = await reader.read();
                                if (value) {
                                    buffer += decoder.decode(value, { stream: true });
                                    const lines = buffer.split('\n');
                                    buffer = lines.pop() || '';

                                    for (const line of lines) {
                                        const trimmed = line.trim();
                                        if (!trimmed.startsWith('data: ')) continue;
                                        const dataStr = trimmed.slice(6).trim();
                                        if (dataStr === '[DONE]') break;
                                        try {
                                            const parsed = JSON.parse(dataStr);
                                            const delta = parsed.choices?.[0]?.delta?.content || parsed.choices?.[0]?.message?.content || '';
                                            if (delta) {
                                                fullText += delta;
                                                testOutputLog.value += delta;
                                            }
                                        } catch {}
                                    }
                                }
                                if (done) break;
                            }

                            if (buffer.trim().startsWith('data: ')) {
                                const dataStr = buffer.trim().slice(6).trim();
                                if (dataStr !== '[DONE]') {
                                    try {
                                        const parsed = JSON.parse(dataStr);
                                        const delta = parsed.choices?.[0]?.delta?.content || parsed.choices?.[0]?.message?.content || '';
                                        if (delta) {
                                            fullText += delta;
                                            testOutputLog.value += delta;
                                        }
                                    } catch {}
                                }
                            }

                            const elapsed = ((Date.now() - startTime) / 1000).toFixed(2);
                            testDuration.value = Number(elapsed);
                            testResultText.value = fullText;
                            if (testResultMedia.value.length === 0) {
                                testResultMedia.value = extractMediaFromText(fullText);
                            }
                            testStatus.value = 'done';
                            testStatusText.value = `打字机响应完成 (${elapsed}s)`;
                        } else {
                            const result = await res.json();
                            const elapsed = ((Date.now() - startTime) / 1000).toFixed(2);
                            testDuration.value = Number(elapsed);
                            testOutputLog.value += `\n[${new Date().toLocaleTimeString()}] 收到返回结果\n`;
                            const jsonStr = JSON.stringify(result, null, 2);
                            testResultText.value = jsonStr;
                            if (testResultMedia.value.length === 0) {
                                testResultMedia.value = extractMediaFromText(jsonStr);
                            }
                            testStatus.value = 'done';
                            testStatusText.value = `完成 (${elapsed}s)`;
                        }

                        // 刷新日志列表
                        fetchRequestLogs(1);

                    } catch (err) {
                        const elapsed = ((Date.now() - startTime) / 1000).toFixed(2);
                        testDuration.value = Number(elapsed);
                        testOutputLog.value += `\n❌ 测试报错: ${err.message}\n`;
                        testStatus.value = 'error';
                        testStatusText.value = '测试失败';
                    } finally {
                        testGenerating.value = false;
                    }
                };

                // 受控的单向页面切换方法，彻底杜绝 Watcher 与 hashchange 的递归冲突
                const switchPage = (pageId) => {
                    if (!pageId) return;
                    activePage.value = pageId;
                    try {
                        history.replaceState(null, '', `#${pageId}`);
                    } catch {}
                    refreshIcons(50);
                    if (pageId === 'request-logs') {
                        fetchRequestLogs(1);
                    } else if (pageId === 'media-gallery') {
                        fetchMediaGallery();
                    } else if (pageId === 'auth') {
                        fetchAuthInfo();
                    }
                };

            return {
                // 全局 & UI
                activePage, switchPage, isDark, loading, version, authorized, loginPass, loginError, toasts, navItems, currentPageTitle, currentPageDesc,
                toggleTheme, login, logout, fetchData, formatNumber, showToast,

                // 仪表盘
                stats, requestMix, tokenChartData, chartView, usageChartLabels, toggleChartView,

                // 异步生成媒体库 (Media Gallery)
                mediaItems, mediaStats, mediaSearchQuery, mediaTypeFilter, previewMediaModal, filteredMediaItems,
                fetchMediaGallery, clearAllMediaGallery, deleteSingleMedia, openMediaModal, closeMediaModal, formatFileSize,

                // 渠道管理 (Accounts)
                accounts, searchQuery, channelFilter, channelNames, filteredAccounts, newAcc, editingId, modal,
                openModal, closeModal, submitAccount, toggleAccount, resetAccount, deleteAccount, toggleChannelGroup, deleteChannelGroup,
                addSupportedModel: (e) => {
                    const val = e.target.value;
                    if (!val) return;
                    const newModels = val.split(/[,，]/).map(m => m.trim()).filter(Boolean);
                    const current = (newAcc.value.models || '').split(/[,，]/).map(m => m.trim()).filter(Boolean);
                    let updated = false;
                    for (const newMod of newModels) {
                        if (!current.includes(newMod)) {
                            current.push(newMod);
                            updated = true;
                        }
                    }
                    if (updated) {
                        newAcc.value.models = current.join(', ');
                    }
                    e.target.value = '';
                },
                removeSupportedModel: (mod) => {
                    const current = (newAcc.value.models || '').split(/[,，]/).map(m => m.trim()).filter(Boolean);
                    newAcc.value.models = current.filter(m => m !== mod).join(', ');
                },
                editAccount: (acc) => openModal('edit', acc),
                statusStyle, getStatusCn, getProviderName, filteredAvailableModels,

                // 浏览器账号 (Browser Accounts)
                browserAccounts, browserSearchQuery, filteredBrowserAccounts, browserEnabledCount, browserLoginLikelyCount,
                browserModal, browserFingerprintModal, browserAccountForm, isProbing,
                openBrowserModal, closeBrowserModal, submitBrowserAccount, openBrowserLogin, syncBrowserState,
                addBrowserStateToChannel, probeBrowserAccount, viewBrowserFingerprint, closeBrowserFingerprintModal,
                toggleBrowserAccount, deleteBrowserAccount, formatDateTime, probeStatusStyle, probeStatusText,

                // 模型管理 (Models)
                models, modelSearchQuery, modelEnabledFilter, modelProviderFilter, filteredModels, modelModal, currentModel, originalModelId,
                openModelModal, saveModel, deleteModel, toggleModelEnabled, getModelTypeBadgeClass, getModelTypeName,
                addProvider: (e) => {
                    const val = e.target.value;
                    if (!val) return;
                    let existing = currentModel.value.owned_by ? currentModel.value.owned_by.split(/[,，]/).map(p => p.trim()).filter(Boolean) : [];
                    if (!existing.includes(val)) {
                        existing.push(val);
                        currentModel.value.owned_by = existing.join(', ');
                    }
                    e.target.value = '';
                },
                removeProvider: (name) => {
                    let existing = currentModel.value.owned_by ? currentModel.value.owned_by.split(/[,，]/).map(p => p.trim()).filter(Boolean) : [];
                    existing = existing.filter(p => p !== name);
                    currentModel.value.owned_by = existing.join(', ');
                },

                // 即梦模型 (Jimeng Models)
                jimengModels, jimengModelSearchQuery, jimengModelEnabledFilter, filteredJimengModels,
                jimengModelModal, currentJimengModel, originalJimengModelId,
                openJimengModelModal, saveJimengModel, deleteJimengModel, toggleJimengModelEnabled,

                // 结构化请求日志 (Request Logs)
                requestLogs, logSearchQuery, logAccountFilter, logAccountOptions, logActionFilter, logStatusFilter, logFilteredStats, requestLogsPagination, logDetailModal, filteredRequestLogs,
                fetchRequestLogs, onLogSearchInput, filterLogsByAccount, resetLogFilters, changeLogPage, openLogDetailModal, closeLogDetailModal, clearRequestLogs, extractedMediaUrls, isImageUrl, isVideoUrl, isAudioUrl,

                // 模型测试 Playground
                playgroundConfig, selectedTestModel, testPrompt, uploadedImages, testStatus, testStatusText, testOutputLog,
                testResultText, testResultMedia, testGenerating, testDuration, collapsedCategories, availableTestModels, categorisedModels,
                toggleCategoryCollapse, getModelTagStyle, getModelTagLabel, selectTestModel, getSubmitButtonText,
                fileInputRef, triggerFileInput, handleImageFiles, removeUploadedImage, startModelTest, downloadMediaFile, extractMediaFromText,

                // 统计分析 (Usage)
                usageChartData, resourceEfficiency,

                // 鉴权管理 (Auth)
                authInfo, newApiKeyName, revealedKeyIds, firstEnabledApiKey, apiBaseUrl,
                maskApiKey, toggleRevealKey, copyText, fetchAuthInfo,
                createRandomApiKey, toggleApiKeyEnabled, regenerateApiKey, deleteApiKey, saveAuthConfig,

                // 系统设置 (Settings)
                settings, policies, passChange, seedreamModelOptions,
                saveSettings, restartService, resetAllUsage, clearLocalMedia,
                addPolicy, removePolicy, savePolicies
            };
        }
    }).mount('#app');
});
