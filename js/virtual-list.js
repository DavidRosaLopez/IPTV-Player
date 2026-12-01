/**
 * virtual-list.js — Virtual scroll renderer for channel grid
 * Only renders visible rows — handles 10,000+ channels smoothly
 * Performance: pre-cached sub-element references on card creation.
 */
import { DeviceProfile } from './device-profile.js';

export const VirtualList = (() => {
  let COLS        = 2;
  let ITEM_H      = 74;   // px — card height + gap
  let ITEM_GAP    = 12;
  let PADDING     = 16;
  let BUFFER_ROWS = 4;    // extra rows above/below viewport
  let _layout     = 'tv';

  let _container   = null;
  let _items       = [];
  let _onSelect    = null;
  let _onFocusChange = null;
  let _getFavBadge = null;
  let _focusedIdx  = 0;
  let _selectedIdx = -1;
  let _scrollTop   = 0;
  let _rafId       = null;
  let _domCache    = {};    // index → DOM element
  let _pool        = [];    // recycled DOM elements
  let _colW        = 0;    // cacheado al inicializar, evita offsetWidth en cada tarjeta
  let _vH          = 900;   // cacheado de offsetHeight
  let _eventsBound = false;
  let _scrolling   = false;
  let _scrollSettleRaf = null;
  let _lastScrollAt = 0;
  let _logoResumeTimer = null;
  let _suppressLogosUntil = 0;
  let _showFocusClass = true;

  const ImageQueue = (() => {
    const queue = [];
    const activeRequests = new Set();
    let active = 0;
    let generation = 0;
    const MAX = DeviceProfile.virtualList.imageConcurrency;
    const process = () => {
      while(active < MAX && queue.length > 0) {
        let bestIdx = 0;
        for (let i = 1; i < queue.length; i++) {
          if (queue[i].priority > queue[bestIdx].priority) bestIdx = i;
        }
        const { imgEl, src, gen } = queue.splice(bestIdx, 1)[0];
        if (gen !== generation || imgEl.dataset.targetSrc !== src) continue;
        active++;
        
        const loader = new Image();
        const request = { loader };
        activeRequests.add(request);
        const finish = () => {
          if (!activeRequests.delete(request)) return;
          active--;
          process();
        };
        
        loader.onload = () => {
          const applyLoaded = () => {
            if (gen === generation && imgEl.dataset.targetSrc === src) {
              imgEl.src = src;
              imgEl.dataset.logoLoaded = '1';
              imgEl.style.display = '';
              const el = imgEl.closest ? imgEl.closest('.channel-card') : null;
              if (el) _hideMediaFallback(el);
            }
            finish();
          };
          if (typeof loader.decode === 'function') {
            loader.decode().then(applyLoaded, applyLoaded);
          } else {
            applyLoaded();
          }
        };
        loader.onerror = () => {
          if (gen === generation && imgEl.dataset.targetSrc === src) {
            imgEl.dataset.targetSrc = ''; // Allow retry later
            _showMediaFallback(imgEl);
          }
          finish();
        };
        loader.src = src;
      }
    };
    return {
      add: (imgEl, src, priority = 0) => {
        if (imgEl.dataset.targetSrc === src && (imgEl.dataset.logoLoaded === '1' || (Number(imgEl.dataset.logoGen || 0) === generation && Number(imgEl.dataset.logoPriority || 0) >= priority))) return;
        
        imgEl.dataset.targetSrc = src;
        imgEl.dataset.logoPriority = String(priority);
        imgEl.dataset.logoGen = String(generation);
        if (imgEl.src && !imgEl.src.startsWith('data:')) {
          imgEl.src = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
        }
        for (let i = queue.length - 1; i >= 0; i--) {
          if (queue[i].imgEl === imgEl) queue.splice(i, 1);
        }
        queue.push({ imgEl, src, priority, gen: generation });
        process();
      },
      // Discard pending requests so new icons aren't queued behind stale ones.
      flush: () => {
        queue.length = 0;
        generation++;
        for (const request of Array.from(activeRequests)) {
          activeRequests.delete(request);
          request.loader.onload = null;
          request.loader.onerror = null;
          try { request.loader.src = ''; } catch(e) {}
          active--;
        }
        if (active < 0) active = 0;
      },
      getGeneration: () => generation
    };
  })();

  function init({ containerId, items, onSelect, onFocusChange, getFavBadge, layout = 'tv' }) {
    _layout = layout;
    if (_layout === 'poster') {
      COLS = 5;
      ITEM_H = 460;
      ITEM_GAP = 20;
    } else {
      COLS = 2;
      ITEM_H = 74;
      ITEM_GAP = 12;
    }

    _container   = document.getElementById(containerId);
    if (_container) _container.innerHTML = ''; // FIX OVERLAPPING
    _items       = items;
    _onSelect    = onSelect;
    _onFocusChange = onFocusChange;
    _getFavBadge = getFavBadge;
    _focusedIdx  = 0;
    _scrollTop   = 0;
    _domCache    = {};
    _pool        = [];
    ImageQueue.flush(); // Discard stale requests from previous list
    // Cachear propiedades geométricas UNA sola vez (fuerzan reflow)
    if (_container) {
      _colW = (_container.offsetWidth - PADDING * 2 - ITEM_GAP * (COLS - 1)) / COLS;
      _vH   = _container.offsetHeight || 900;
    }
    _render();

    if (!_eventsBound) {
      _eventsBound = true;
      _container.addEventListener('scroll', _onScroll, { passive: true });
      _container.addEventListener('click', (e) => {
        const card = e.target.closest('.channel-card');
        if (!card) return;
        const i = parseInt(card.dataset.idx);
        setFocused(i);
        if (_onSelect) _onSelect(_items[i]);
      });
      _container.addEventListener('mouseover', (e) => {
        const card = e.target.closest('.channel-card');
        if (!card) return;
        const i = parseInt(card.dataset.idx);
        if (i !== _focusedIdx) setFocused(i);
      });
    }
  }

  let _sentinel = null;

  function update(items, { preserveFocus = false } = {}) {
    ImageQueue.flush(); // Discard stale requests from previous country/group
    const prevFocusedIdx = _focusedIdx;
    const prevFocusedId = _items?.[_focusedIdx]?.id || null;
    const prevSelectedId = _items?.[_selectedIdx]?.id || null;
    const prevScrollTop = _scrollTop;
    _items = items;
    if (preserveFocus) {
      let nextIdx = prevFocusedIdx;
      if (prevFocusedId) {
        const foundIdx = _items.findIndex(item => item?.id === prevFocusedId);
        if (foundIdx >= 0) nextIdx = foundIdx;
      }
      if (!Number.isFinite(nextIdx)) nextIdx = 0;
      _focusedIdx = _items.length > 0 ? Math.max(0, Math.min(_items.length - 1, nextIdx)) : -1;
      _scrollTop = Math.max(0, prevScrollTop);
      if (_container) _container.scrollTop = _scrollTop;
    } else {
      _focusedIdx = 0;
      _scrollTop  = 0;
      if (_container) _container.scrollTop = 0;
    }
    if (prevSelectedId) {
      const foundSelectedIdx = _items.findIndex(item => item?.id === prevSelectedId);
      _selectedIdx = foundSelectedIdx >= 0 ? foundSelectedIdx : -1;
    } else {
      _selectedIdx = -1;
    }
    _domCache   = {};
    if (_container) _container.innerHTML = '';
    _pool = [];
    _sentinel = null;
    _render();
  }

  function setFocused(idx) {
    setSelected(idx);
    if (_focusedIdx >= 0) _unfocus(_focusedIdx);
    if (idx < 0) {
      _focusedIdx = -1;
      return;
    }
    _focusedIdx = Math.max(0, Math.min(_items.length - 1, idx));
    _scrollToVisible(_focusedIdx);
    _focus(_focusedIdx);
    if (_onFocusChange) _onFocusChange(_items[_focusedIdx]);
  }

  function getFocused() { return _focusedIdx; }

  function setSelected(idx) {
    if (_selectedIdx >= 0) _unselect(_selectedIdx);
    if (idx < 0) {
      _selectedIdx = -1;
      return;
    }
    _selectedIdx = Math.max(0, Math.min(_items.length - 1, idx));
    _select(_selectedIdx);
  }

  function setFocusVisible(visible) {
    const next = Boolean(visible);
    if (_showFocusClass === next) return;
    _showFocusClass = next;
    if (_showFocusClass) {
      if (_focusedIdx < 0) return;
      _focus(_focusedIdx);
      _scrollToVisible(_focusedIdx);
    } else {
      _unfocus(_focusedIdx);
    }
  }

  function move(dir) {
    let next = _focusedIdx;
    const col = _focusedIdx % COLS;
    if (dir === 'down')  next = Math.min(_items.length - 1, _focusedIdx + COLS);
    if (dir === 'up')    next = Math.max(0, _focusedIdx - COLS);
    if (dir === 'right' && col < COLS - 1) next = Math.min(_items.length - 1, _focusedIdx + 1);
    if (dir === 'left' && col > 0)  next = Math.max(0, _focusedIdx - 1);
    if (next !== _focusedIdx) setFocused(next);
  }

  function getItem(idx) { return _items[idx]; }
  function getItems() { return _items; }
  function getCurrentItem() { return _items[_focusedIdx]; }
  function getFocusedElement() { return _domCache[_focusedIdx] || null; }
  function getSelectedElement() { return _domCache[_selectedIdx] || null; }
  function _ensureRefs(el) {
    if (el._favBadge && el._img && el._fallback && el._name) return el;
    el._favBadge = el._favBadge || el.querySelector('.fav-badge');
    el._img = el._img || el.querySelector('.channel-logo');
    el._fallback = el._fallback || el.querySelector('.channel-logo-fallback');
    if (!el._fallback) {
      el._fallback = document.createElement('span');
      el._fallback.className = 'channel-logo-fallback material-symbols-rounded';
      el._fallback.style.display = 'none';
      el._fallback.textContent = 'tv';
      el.insertBefore(el._fallback, el.querySelector('.channel-info'));
    }
    el._name = el._name || el.querySelector('.channel-name');
    return el;
  }

  function _getLogoPriority(idx) {
    if (idx === _focusedIdx) return 3;
    const row = Math.floor(idx / COLS);
    const y = PADDING + row * (ITEM_H + ITEM_GAP);
    if (y + ITEM_H >= _scrollTop && y <= _scrollTop + _vH) return 2;
    return 1;
  }

  function _queueLogo(img, src, idx) {
    ImageQueue.add(img, src, _getLogoPriority(idx));
  }

  function _needsLogoRetry(img, src) {
    return !img || !src || img.dataset.targetSrc !== src || img.dataset.logoLoaded !== '1';
  }

  function _applyDirectLogo(img, src) {
    if (!img || !src) return;
    const el = img.closest ? img.closest('.channel-card') : null;
    img.dataset.targetSrc = src;
    img.dataset.logoPriority = '3';
    img.dataset.logoGen = String(ImageQueue.getGeneration());
    img.onload = () => {
      _showMediaImage(img, el);
    };
    img.onerror = () => {
      img.dataset.targetSrc = '';
      _showMediaFallback(img);
    };
    if (img.getAttribute('src') !== src) img.src = src;
    img.style.display = '';
  }

  function _showMediaImage(img, el) {
    if (!img) return;
    const targetSrc = img.dataset.targetSrc;
    if (!img.getAttribute('src') && targetSrc) {
      img.src = targetSrc;
    }
    img.style.display = '';
    if (el) _hideMediaFallback(el);
  }

  function _setFallbackIcon(el) {
    const fallback = _ensureRefs(el)._fallback;
    if (!fallback) return;
    if (el.dataset.mediaType === 'series') fallback.textContent = 'live_tv';
    else fallback.textContent = _layout === 'poster' ? 'movie' : 'tv';
  }

  function _showMediaFallback(img) {
    const el = img && img.closest ? img.closest('.channel-card') : null;
    if (!el) return;
    _setFallbackIcon(el);
    img.dataset.targetSrc = '';
    img.dataset.logoLoaded = '';
    img.dataset.logoPriority = '';
    img.removeAttribute('src');
    img.src = '';
    img.style.display = 'none';
    const fallback = _ensureRefs(el)._fallback;
    if (fallback) fallback.style.display = 'flex';
  }

  function _hideMediaFallback(el) {
    const fallback = _ensureRefs(el)._fallback;
    if (fallback) fallback.style.display = 'none';
  }

  function _showLoadingFallback(el) {
    _setFallbackIcon(el);
    const img = _ensureRefs(el)._img;
    if (img) {
      img.removeAttribute('src');
      img.style.display = 'none';
    }
    const fallback = _ensureRefs(el)._fallback;
    if (fallback) fallback.style.display = 'flex';
  }

  function _shouldDeferLogos() {
    return _scrolling || performance.now() < _suppressLogosUntil;
  }

  function _suspendLogoLoading(ms) {
    if (!ms) return;
    _suppressLogosUntil = performance.now() + ms;
    ImageQueue.flush();
    if (_logoResumeTimer) clearTimeout(_logoResumeTimer);
    _logoResumeTimer = setTimeout(() => {
      _logoResumeTimer = null;
      if (!_scrolling) _updateVisibleLogos();
    }, ms + 20);
  }

  // ── RENDER ───────────────────────────────────────────
  function _render() {
    if (!_container) return;
    const rowCount    = Math.ceil(_items.length / COLS);
    const totalH      = rowCount * (ITEM_H + ITEM_GAP) + PADDING * 2;

    // Sentinel div to maintain scroll height without breaking flexbox
    _container.style.position = 'relative';
    _container.style.overflow = 'hidden auto';
    _container.style.height   = ''; 

    if (!_sentinel) {
      _sentinel = document.createElement('div');
      _sentinel.style.width = '1px';
      _container.appendChild(_sentinel);
    }
    _sentinel.style.height = totalH + 'px';

    _renderVisible();
  }

  function _renderVisible() {
    if (!_container) return;
    // Usamos las variables cacheadas _vH y _scrollTop para no forzar reflows
    const startRow    = Math.max(0, Math.floor(_scrollTop / (ITEM_H + ITEM_GAP)) - BUFFER_ROWS);
    const endRow      = Math.min(Math.ceil(_items.length / COLS) - 1,
                          Math.ceil((_scrollTop + _vH) / (ITEM_H + ITEM_GAP)) + BUFFER_ROWS);

    const startIdx = startRow * COLS;
    const endIdx   = Math.min(_items.length - 1, (endRow + 1) * COLS - 1);

    // Remove out-of-view cached elements and recycle them
    for (const key in _domCache) {
      const i = parseInt(key);
      if (i < startIdx || i > endIdx) {
        const el = _domCache[key];
        el.remove();
        if (_pool.length < 30) {
          _pool.push(el);
        }
        delete _domCache[key];
      }
    }

    // Create or reuse visible elements
    let fragment = null;

    for (let i = startIdx; i <= endIdx; i++) {
      if (_domCache[i]) {
        continue;
      }
      
      if (!fragment) fragment = document.createDocumentFragment();

      let el;
      if (_pool.length > 0) {
        el = _pool.pop();
        _ensureRefs(el);
        // Clear stale targetSrc so ImageQueue doesn't skip re-loading on reuse
        const recycledImg = el._img;
        if (recycledImg) {
          recycledImg.dataset.targetSrc = '';
          recycledImg.dataset.logoLoaded = '';
          recycledImg.dataset.logoPriority = '';
          recycledImg.dataset.logoGen = '';
          recycledImg.loading = _layout === 'poster' ? 'eager' : 'lazy';
          recycledImg.decoding = 'async';
          try { recycledImg.fetchPriority = _layout === 'poster' ? 'high' : 'auto'; } catch(e) {}
        }
      } else {
        el = document.createElement('div');
        el.className = 'channel-card';
        el.style.position = 'absolute';
        el.style.top = '0';
        el.style.left = '0';
        // Pre-build structure ONLY once per new node
        el.innerHTML = '<span class="fav-badge material-symbols-rounded" style="display:none">favorite</span><img class="channel-logo" style="display:none" loading="lazy" decoding="async"><span class="channel-logo-fallback material-symbols-rounded" style="display:none">tv</span><div class="channel-info"><div class="channel-name"></div></div>';
        _ensureRefs(el);
        if (el._img) {
          el._img.loading = _layout === 'poster' ? 'eager' : 'lazy';
          el._img.decoding = 'async';
          try { el._img.fetchPriority = _layout === 'poster' ? 'high' : 'auto'; } catch(e) {}
        }
      }
      _updateCard(el, i);
      fragment.appendChild(el);
      _domCache[i] = el;
    }

    if (fragment) {
      _container.appendChild(fragment);
    }
  }

  function refreshVisible() {
    if (!_container) return;
    for (const key in _domCache) {
      const i = parseInt(key);
      const el = _domCache[key];
      const ch = _items[i];
      const isFav  = _getFavBadge ? _getFavBadge(ch.id) : false;

      // Use cached refs — no querySelector needed
      const fav = _ensureRefs(el)._favBadge;
      if (fav) fav.style.display = isFav ? '' : 'none';

      const img = el._img;
      if (img) {
        if (ch.logo) {
          const src = _safeStr(ch.logo);
          if (!src) {
            _showMediaFallback(img);
            continue;
          }
          // Route through ImageQueue so broken/stale images are retried properly
          if (_needsLogoRetry(img, src)) {
            _queueLogo(img, src, i);
            _showLoadingFallback(el);
          } else {
            _showMediaImage(img, el);
          }
        } else {
          img.removeAttribute('src');
          img.dataset.targetSrc = '';
          img.dataset.logoPriority = '';
          img.style.display = 'none';
          _showMediaFallback(img);
        }
      }

      const name = el._name;
      if (name) name.textContent = ch.name || '';
    }
  }

  function _updateCard(el, i) {
    const ch  = _items[i];
    const col = i % COLS;
    const row = Math.floor(i / COLS);
    const y   = PADDING + row * (ITEM_H + ITEM_GAP);
    const x   = PADDING + col * (_colW + ITEM_GAP);

    el.classList.toggle('poster', _layout === 'poster');
    el.classList.toggle('focused', i === _focusedIdx && _showFocusClass);
    el.classList.toggle('selected', i === _selectedIdx);
    el.style.transform = `translate3d(${x}px,${y}px,0)`;
    if (el._w !== _colW) {
      el.style.width = `${_colW}px`;
      el._w = _colW;
    }
    if (el._h !== ITEM_H) {
      el.style.height = `${ITEM_H}px`;
      el._h = ITEM_H;
    }
    el.dataset.idx = i;
    el.dataset.mediaType = ch.type || (_layout === 'poster' ? 'vod' : 'tv');

    const isFav  = _getFavBadge ? _getFavBadge(ch.id) : false;

    // Use cached refs — fall back to querySelector for recycled pool elements that may lack refs
    const fav = _ensureRefs(el)._favBadge;
    if (fav) fav.style.display = isFav ? '' : 'none';

    const img = el._img;
    if (img) {
      _setFallbackIcon(el);
        if (ch.logo) {
          const src = _safeStr(ch.logo);
          if (!src) {
            img.removeAttribute('src');
            img.dataset.targetSrc = '';
            img.dataset.logoPriority = '';
            img.dataset.logoGen = '';
            img.style.display = 'none';
            _showMediaFallback(img);
            return el;
          }
          if (_shouldDeferLogos()) {
            // Mientras hace scroll, diferir solo si la imagen aún no estaba cargada
            if (_needsLogoRetry(img, src)) {
              img.dataset.targetSrc = '';
              img.dataset.logoLoaded = '';
              img.dataset.logoPriority = '';
              img.dataset.logoGen = '';
              _showLoadingFallback(el);
            }
          } else {
            // Solo actualizar src si cambia para evitar parpadeos de red
            if (_needsLogoRetry(img, src)) {
              _queueLogo(img, src, i);
              _showLoadingFallback(el);
            } else {
              _showMediaImage(img, el);
            }
          }
        } else {
          img.removeAttribute('src');
          img.dataset.targetSrc = '';
          img.dataset.logoPriority = '';
          img.dataset.logoGen = '';
          img.style.display = 'none';
          _showMediaFallback(img);
        }
    }

    const name = el._name;
    if (name) name.textContent = ch.name || '';

    return el;
  }

  function _focus(idx) {
    const el = _domCache[idx];
    if (!el) return;
    if (_showFocusClass) el.classList.add('focused');
    const ch = _items[idx];
    const img = el._img;
    if (!_shouldDeferLogos() && img && ch && ch.logo) {
      const src = _safeStr(ch.logo);
      if (src && (_layout === 'poster' || _needsLogoRetry(img, src))) {
        _queueLogo(img, src, idx);
      }
    }
  }

  function refreshFavoriteBadges() {
    if (!_container) return;
    for (const key in _domCache) {
      const i = parseInt(key);
      const el = _domCache[key];
      const ch = _items[i];
      if (!ch) continue;
      const fav = _ensureRefs(el)._favBadge;
      if (fav) fav.style.display = _getFavBadge && _getFavBadge(ch.id) ? '' : 'none';
    }
  }
  function _unfocus(idx) {
    const el = _domCache[idx];
    if (el) el.classList.remove('focused');
  }

  function _select(idx) {
    const el = _domCache[idx];
    if (el) el.classList.add('selected');
  }

  function _unselect(idx) {
    const el = _domCache[idx];
    if (el) el.classList.remove('selected');
  }

  function _scrollToVisible(idx) {
    if (!_container) return;
    const row = Math.floor(idx / COLS);
    const y   = row * (ITEM_H + ITEM_GAP) + PADDING;
    const prevScrollTop = _scrollTop;
    if (_layout === 'poster') {
      const centerTarget = Math.max(0, y - Math.max(0, (_vH - ITEM_H) / 2));
      _scrollTop = centerTarget;
    } else if (y < _scrollTop) {
      // Usar la posición cacheada evita leer .scrollTop y forzar un reflow síncrono por cada pulsación
      _scrollTop = y - PADDING;
    } else if (y + ITEM_H > _scrollTop + _vH) {
      _scrollTop = y + ITEM_H - _vH + PADDING;
    }
    if (_scrollTop !== prevScrollTop) {
      _suspendLogoLoading(DeviceProfile.virtualList.logoPauseAfterNavMs);
      _container.scrollTop = _scrollTop;
      _renderVisible();
    }
  }

  function _onScroll() {
    if (_container) _scrollTop = _container.scrollTop; // Actualizar el caché real cuando ocurre el evento
    _lastScrollAt = performance.now();
    if (!_scrolling && _layout !== 'poster') ImageQueue.flush();
    _scrolling = true;

    if (!_rafId) {
      _rafId = requestAnimationFrame(() => {
        _rafId = null;
        _renderVisible();
      });
    }

    if (_scrollSettleRaf) return;
    const checkSettled = () => {
      const elapsed = performance.now() - _lastScrollAt;
      if (elapsed < 120) {
        _scrollSettleRaf = requestAnimationFrame(checkSettled);
        return;
      }
      _scrollSettleRaf = null;
      _scrolling = false;
      _updateVisibleLogos();
    };
    _scrollSettleRaf = requestAnimationFrame(checkSettled);
  }

  function _updateVisibleLogos() {
    for (const key in _domCache) {
      const i = parseInt(key);
      const el = _domCache[key];
      const ch = _items[i];
      if (!ch) continue;
      const img = el._img;
      if (img && ch.logo) {
        const src = _safeStr(ch.logo);
        if (_needsLogoRetry(img, src)) {
          _queueLogo(img, src, i);
        }
      }
    }
  }

  function _safeStr(s) {
    const url = String(s || '').trim();
    return /^(https?:|data:image\/)/i.test(url) ? url : '';
  }

  function refreshLayout() {
    if (!_container) return;
    _colW = (_container.offsetWidth - PADDING * 2 - ITEM_GAP * (COLS - 1)) / COLS;
    _vH = _container.offsetHeight || 900;
    const rowCount = Math.ceil(_items.length / COLS);
    if (_sentinel) _sentinel.style.height = (rowCount * (ITEM_H + ITEM_GAP) + PADDING * 2) + 'px';
    for (const key in _domCache) {
      const i = parseInt(key);
      const col = i % COLS;
      const row = Math.floor(i / COLS);
      const el = _domCache[key];
      el.style.cssText = `position:absolute;top:0;left:0;transform:translate3d(${PADDING + col * (_colW + ITEM_GAP)}px,${PADDING + row * (ITEM_H + ITEM_GAP)}px,0);width:${_colW}px;height:${ITEM_H}px;`;
    }
  }

  return { init, update, setFocused, setSelected, getFocused, move, getItem, getItems, getCurrentItem, getFocusedElement, getSelectedElement, refreshVisible, refreshFavoriteBadges, setFocusVisible, refreshLayout };
})();
