/* Offline status is measured by the service worker, never inferred from connection state. */
let offlineRegistration = null;
let offlineState = null;
let offlineAutoStarted = false;
let offlineUpdateRequested = false;
let offlineWaitingTimer = null;
const offlineSupported = 'serviceWorker' in navigator && window.isSecureContext;

function showOffline(state) {
  offlineState = state;
  const title = document.getElementById('offline-title');
  const note = document.getElementById('offline-note');
  const bar = document.getElementById('offline-progress');
  const button = document.getElementById('offline-download');
  const panel = document.getElementById('offline-panel');
  const online = navigator.onLine;
  panel.dataset.ready = state.ready ? 'true' : 'false';
  const progress = state.total ? Math.floor(100 * state.done / state.total) : 0;
  bar.max = state.total || 1;
  bar.value = state.done || 0;
  bar.hidden = !state.total || state.ready;
  if (state.ready) {
    title.textContent = (online ? '오프라인 학습 준비 완료' : '오프라인 사용 중') + ' · 음원 ' + state.total.toLocaleString() + '개 저장됨';
    note.textContent = '비행기 모드에서도 교재, 발음 듣기, 퀴즈, 녹음 연습을 사용할 수 있어요. 브라우저 데이터를 삭제하면 다시 저장해야 합니다.';
    button.hidden = true;
  } else {
    title.textContent = state.downloading ? '오프라인 저장 중 · ' + progress + '%'
      : (state.error ? '오프라인 저장이 중단되었습니다' : '오프라인 학습 준비 중') + (state.total ? ' · ' + progress + '%' : '');
    const count = state.total ? '음원 ' + state.done.toLocaleString() + ' / ' + state.total.toLocaleString() + '개 · ' : '';
    note.textContent = count + (!online ? '인터넷에 연결한 뒤 이어받기를 눌러 주세요.'
      : state.error ? '연결 및 저장 공간을 확인한 후 이어받기를 눌러 주세요. 이미 받은 파일은 유지됩니다.'
      : state.downloading ? 'Wi-Fi 연결 상태에서 앱을 열어두세요. 저장이 끝나면 비행기 모드에서도 이용할 수 있습니다.'
      : '발음 음원까지 모두 저장하면 인터넷 없이 이용할 수 있습니다.');
    button.hidden = false;
    button.disabled = !online || state.downloading;
    button.textContent = state.downloading ? '저장 중…' : state.done ? '이어받기' : '오프라인 저장';
  }
}
function queryOffline() {
  const worker = navigator.serviceWorker.controller || offlineRegistration?.active;
  if (!worker) return Promise.reject(new Error('Service worker not active'));
  return new Promise((resolve,reject) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => {channel.port1.close();reject(new Error('Offline status timed out'));},15000);
    channel.port1.onmessage = event => {
      clearTimeout(timer); channel.port1.close(); resolve(event.data);
    };
    worker.postMessage({type:'OFFLINE_STATUS'},[channel.port2]);
  });
}
async function refreshOffline(auto=false) {
  if (!offlineSupported) return;
  try {
    const state = await queryOffline();
    showOffline(state);
    if (auto && !offlineAutoStarted && !state.ready && !state.downloading && navigator.onLine) {
      offlineAutoStarted = true;
      await downloadOffline(false);
    }
  } catch {
    if (navigator.serviceWorker.controller || offlineRegistration?.active) {
      showOffline({...offlineState,ready:false,downloading:false,error:true});
    }
  }
}
async function downloadOffline(userInitiated=true) {
  if (!navigator.onLine) return;
  try { await navigator.storage?.persist?.(); } catch {}
  const worker = navigator.serviceWorker.controller || offlineRegistration?.active;
  if (!worker) {
    statusEl.textContent='오프라인 기능을 활성화하는 중입니다. 잠시 후 다시 시도해 주세요.';
    if(offlineRegistration) offlineRegistration.update().catch(()=>{});
    else initOffline();
    return;
  }
  showOffline({...offlineState,ready:false,error:false,downloading:true});
  worker.postMessage({type:'OFFLINE_DOWNLOAD'});
  // A suspended mobile process may stop the worker without a final message.
  // Re-check actual storage after a long silence.
  scheduleOfflineCheck();
}
function scheduleOfflineCheck() {
  clearTimeout(offlineWaitingTimer);
  offlineWaitingTimer = setTimeout(() => refreshOffline(false), 50000);
}
async function initOffline() {
  if (!offlineSupported) {
    document.getElementById('offline-title').textContent='오프라인 저장을 지원하지 않는 환경입니다';
    document.getElementById('offline-note').textContent='스마트폰 Chrome 또는 Safari에서 앱 주소를 열어 주세요.';
    document.getElementById('offline-download').hidden=true;
    return;
  }
  if (!offlineRegistration) {
    try {
      offlineRegistration = await navigator.serviceWorker.register('sw.js',{updateViaCache:'none'});
    } catch {
      // register may fail offline; reuse a registration that is already installed.
      try {offlineRegistration = await navigator.serviceWorker.getRegistration();}catch{}
    }
  }
  if (!offlineRegistration) {
    showOffline({done:0,total:0,ready:false,downloading:false,error:true});
    return;
  }
  if (!offlineRegistration.active && !navigator.serviceWorker.controller) {
    document.getElementById('offline-title').textContent='오프라인 앱 화면 저장 중';
    document.getElementById('offline-download').disabled=true;
    offlineRegistration.installing?.addEventListener('statechange',event=>{
      if (event.target.state==='activated') refreshOffline(true);
      if (event.target.state==='redundant') showOffline({done:0,total:0,ready:false,downloading:false,error:true});
    });
  } else await refreshOffline(true);
}
if (offlineSupported) {
  navigator.serviceWorker.addEventListener('message',event=>{
    if(event.data?.type==='offline-status'){
      showOffline(event.data);
      if(event.data.downloading) scheduleOfflineCheck();
      else clearTimeout(offlineWaitingTimer);
    }
  });
  navigator.serviceWorker.addEventListener('controllerchange',()=>{
    if(offlineUpdateRequested){location.reload();return;}
    offlineAutoStarted=false;
    refreshOffline(true);
  });
  window.addEventListener('online',()=>{
    offlineAutoStarted=false;
    if(offlineRegistration) refreshOffline(true);else initOffline();
  });
  window.addEventListener('offline',()=>{
    if(offlineState) showOffline(offlineState);
    refreshOffline(false);
  });
  document.addEventListener('visibilitychange',()=>{
    if(!document.hidden && offlineRegistration) refreshOffline(false);
  });
  window.addEventListener('pageshow',()=>{if(offlineRegistration) refreshOffline(false)});
}
async function updateApp(){
  if (!navigator.onLine || !offlineSupported) {
    statusEl.textContent='인터넷에 연결한 뒤 업데이트를 확인해 주세요.';
    return;
  }
  statusEl.textContent='앱 업데이트 확인 중';
  try {
    const registration=offlineRegistration || await navigator.serviceWorker.getRegistration();
    if (!registration) {await initOffline();return;}
    const previous=registration.active;
    offlineUpdateRequested=true;
    await registration.update();
    const next=registration.installing || registration.waiting;
    if (next) {
      statusEl.textContent='새 버전을 저장하고 있습니다. 잠시 기다려 주세요.';
      next.addEventListener('statechange',()=>{
        if(next.state==='redundant'){
          offlineUpdateRequested=false;
          statusEl.textContent='업데이트 저장에 실패했습니다. 다시 시도해 주세요.';
        }
      });
    } else if (registration.active && registration.active !== previous) {
      location.reload();
    } else {
      offlineUpdateRequested=false;
      // A newer worker may already have activated through a background update.
      location.reload();
    }
  } catch {
    offlineUpdateRequested=false;
    statusEl.textContent='업데이트를 확인할 수 없습니다. 인터넷 연결을 확인해 주세요.';
  }
}
