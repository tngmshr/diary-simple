import { formatDisplayDate } from './core.js';

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (value == null || value === false) continue;
    if (key === 'className') {
      node.className = value;
    } else if (key === 'textContent') {
      node.textContent = value;
    } else if (key === 'value') {
      node.value = value;
    } else if (key === 'hidden') {
      node.hidden = Boolean(value);
    } else if (key === 'disabled') {
      node.disabled = Boolean(value);
    } else if (key === 'multiple') {
      node.multiple = Boolean(value);
    } else if (key.startsWith('on') && typeof value === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), value);
    } else {
      node.setAttribute(key, value === true ? '' : String(value));
    }
  }
  for (const child of children.flat()) {
    if (child == null || child === false) continue;
    if (typeof child === 'string' || typeof child === 'number') {
      node.appendChild(document.createTextNode(String(child)));
    } else {
      node.appendChild(child);
    }
  }
  return node;
}

function renderTopBar(onBack) {
  return el(
    'header',
    { className: 'top-bar' },
    el('button', {
      type: 'button',
      className: 'btn btn-back',
      textContent: '← もどる',
      onClick: onBack
    })
  );
}

function renderPhotoCard(photo, getPhotoUrl, { editable = false, onRemove } = {}) {
  const img = el('img', {
    className: 'photo-img',
    src: getPhotoUrl(photo),
    alt: '日記の写真'
  });

  if (!editable) {
    return el('div', { className: 'photo-card' }, img);
  }

  const removeButton = el('button', {
    type: 'button',
    className: 'btn btn-secondary',
    textContent: 'この写真を外す'
  });

  const confirmBox = el(
    'div',
    { className: 'confirm-box', hidden: true },
    el('p', {
      className: 'confirm-text',
      textContent: 'この写真を外しますか？'
    }),
    el(
      'div',
      { className: 'button-stack' },
      el('button', {
        type: 'button',
        className: 'btn btn-danger',
        textContent: 'はい、外す',
        onClick: () => {
          confirmBox.hidden = true;
          if (typeof onRemove === 'function') onRemove(photo.id);
        }
      }),
      el('button', {
        type: 'button',
        className: 'btn btn-secondary',
        textContent: 'やめる',
        onClick: () => {
          confirmBox.hidden = true;
          removeButton.hidden = false;
          removeButton.focus();
        }
      })
    )
  );

  removeButton.addEventListener('click', () => {
    removeButton.hidden = true;
    confirmBox.hidden = false;
  });

  return el('div', { className: 'photo-card' }, img, removeButton, confirmBox);
}

export function renderUnsavedBanner({ failedSaves = [], retrying = false, onRetry }) {
  const items = Array.isArray(failedSaves) ? failedSaves : [];
  const headline =
    items.length === 1
      ? `保存できませんでした（${formatDisplayDate(items[0].date, { includeYear: false })}の日記）`
      : `保存できませんでした（${items.length}件の日記）`;
  const detail = items.length > 0 && items[items.length - 1].errorMessage ? items[items.length - 1].errorMessage : '';

  return el(
    'section',
    { className: 'alert-box', role: 'alert', 'data-unsaved-banner': 'true' },
    el('p', { textContent: headline }),
    detail ? el('p', { textContent: detail }) : null,
    el('button', {
      type: 'button',
      className: 'btn btn-primary',
      textContent: retrying ? '保存しています…' : 'もう一度保存する',
      disabled: Boolean(retrying),
      onClick: onRetry
    })
  );
}

export function renderFatalErrorView({ message, onRetry }) {
  return el(
    'main',
    { className: 'fatal-screen' },
    el('h1', { className: 'page-title', textContent: '毎日日記' }),
    el(
      'div',
      { className: 'alert-box', role: 'alert' },
      el('p', { textContent: message })
    ),
    el('button', {
      type: 'button',
      className: 'btn btn-primary',
      textContent: 'もう一度開く',
      onClick: onRetry
    })
  );
}

export function renderHomeView({
  todayKey,
  hasTodayEntry,
  fontSize,
  backupStatus = null,
  onWriteToday,
  onReadList,
  onToggleFontSize
}) {
  const isLarge = fontSize === 'large';
  let backupStatusNode = null;
  if (backupStatus && backupStatus.text) {
    if (backupStatus.level === 'warning') {
      backupStatusNode = el(
        'div',
        { className: 'alert-box backup-status-warning', role: 'alert' },
        el('p', { textContent: backupStatus.text })
      );
    } else {
      backupStatusNode = el('p', {
        className: 'backup-status-line',
        textContent: backupStatus.text
      });
    }
  }

  return el(
    'main',
    { className: 'screen' },
    el(
      'header',
      { className: 'home-header' },
      el('p', { className: 'app-title', textContent: '毎日日記' }),
      el('h1', {
        className: 'today-date',
        textContent: formatDisplayDate(todayKey, { includeYear: false })
      })
    ),
    el(
      'div',
      { className: 'button-stack' },
      el('button', {
        type: 'button',
        className: 'btn btn-primary',
        textContent: hasTodayEntry ? '今日の日記の続きを書く' : '今日の日記を書く',
        onClick: onWriteToday
      }),
      el('button', {
        type: 'button',
        className: 'btn btn-secondary',
        textContent: '前の日記を読む',
        onClick: onReadList
      })
    ),
    el(
      'footer',
      { className: 'home-footer' },
      el('p', {
        className: 'helper-note',
        textContent: isLarge ? 'いまの文字の大きさ：もっと大きい' : 'いまの文字の大きさ：ふつう'
      }),
      el('button', {
        type: 'button',
        className: 'btn btn-subtle',
        textContent: '文字の大きさを変える',
        onClick: onToggleFontSize
      }),
      backupStatusNode
    )
  );
}

export function renderWriteView({
  date,
  includeYear = false,
  initialText = '',
  photos = [],
  getPhotoUrl,
  maxPhotos = 10,
  onBack,
  onInput,
  onCompositionStart,
  onCompositionEnd,
  onStartSpeech,
  onStopSpeech,
  onSelectPhotos,
  onRemovePhoto,
  onFinish
}) {
  const dateText = formatDisplayDate(date, { includeYear });

  const errorText = el('p', { textContent: '' });
  const errorBox = el(
    'div',
    { className: 'alert-box', role: 'alert', hidden: true },
    errorText
  );

  const textarea = el('textarea', {
    className: 'diary-textarea',
    value: initialText,
    rows: 7,
    placeholder: '今日あったことや思ったことを書いてください',
    'aria-label': `${dateText}の日記`,
    onInput,
    onCompositionstart: onCompositionStart,
    onCompositionend: onCompositionEnd
  });

  const saveStatus = el('p', {
    className: 'save-status',
    'aria-live': 'polite',
    textContent: ''
  });

  const speechInterim = el('p', {
    className: 'speech-interim',
    'aria-live': 'polite',
    textContent: ''
  });

  const speechPanel = el(
    'section',
    { className: 'speech-panel', hidden: true },
    el('p', {
      className: 'speech-status',
      textContent: '聞いています。話してください'
    }),
    speechInterim,
    el('button', {
      type: 'button',
      className: 'btn btn-danger',
      textContent: '声を止める',
      onClick: onStopSpeech
    })
  );

  const speechFallbackText = el('p', { textContent: '' });
  const speechFallbackPanel = el(
    'section',
    { className: 'info-panel', hidden: true },
    speechFallbackText,
    el('button', {
      type: 'button',
      className: 'btn btn-secondary',
      textContent: '入力欄へ移る',
      onClick: () => textarea.focus()
    })
  );

  const speechButton = el('button', {
    type: 'button',
    className: 'btn btn-secondary',
    textContent: '声で書く',
    onClick: onStartSpeech
  });

  const fileInput = el('input', {
    type: 'file',
    className: 'file-input-hidden',
    accept: 'image/*',
    multiple: true,
    onChange: () => {
      if (fileInput.files && fileInput.files.length > 0 && typeof onSelectPhotos === 'function') {
        onSelectPhotos(fileInput.files);
      }
      fileInput.value = '';
    }
  });

  const photoButton = el('button', {
    type: 'button',
    className: 'btn btn-secondary',
    textContent: '写真を付ける',
    onClick: () => fileInput.click()
  });

  const finishButton = el('button', {
    type: 'button',
    className: 'btn btn-primary',
    textContent: '書き終わった',
    onClick: onFinish
  });

  const photoMessage = el('p', {
    className: 'photo-message',
    'aria-live': 'polite',
    hidden: true,
    textContent: ''
  });

  const photoCountNote = el('p', {
    className: 'helper-note',
    textContent: ''
  });

  const photoList = el('section', {
    className: 'photo-list',
    'aria-label': '付けた写真'
  });

  function updatePhotos(nextPhotos) {
    while (photoList.firstChild) {
      photoList.removeChild(photoList.firstChild);
    }
    const items = Array.isArray(nextPhotos) ? nextPhotos : [];
    for (const photo of items) {
      photoList.appendChild(
        renderPhotoCard(photo, getPhotoUrl, {
          editable: true,
          onRemove: onRemovePhoto
        })
      );
    }
    if (items.length > 0) {
      photoCountNote.textContent = `写真：${items.length}枚（1日${maxPhotos}枚まで）`;
      photoCountNote.hidden = false;
    } else {
      photoCountNote.textContent = '';
      photoCountNote.hidden = true;
    }
  }

  function setSaveStatus(message, state = 'ok') {
    saveStatus.textContent = message || '';
    saveStatus.className = 'save-status';
    if (state === 'saving') saveStatus.classList.add('is-saving');
    if (state === 'error') saveStatus.classList.add('is-error');
  }

  function setSaveError(message) {
    if (!message) {
      errorText.textContent = '';
      errorBox.hidden = true;
      return;
    }
    errorText.textContent = message;
    errorBox.hidden = false;
  }

  function setSpeechState({ listening = false, interimText = '', fallbackMessage } = {}) {
    speechPanel.hidden = !listening;
    speechButton.hidden = listening;
    speechInterim.textContent = interimText || '';
    if (listening) {
      speechFallbackText.textContent = '';
      speechFallbackPanel.hidden = true;
    } else if (typeof fallbackMessage === 'string') {
      if (fallbackMessage) {
        speechFallbackText.textContent = fallbackMessage;
        speechFallbackPanel.hidden = false;
      } else {
        speechFallbackText.textContent = '';
        speechFallbackPanel.hidden = true;
      }
    }
  }

  function setPhotoMessage(message, { isError = false } = {}) {
    if (!message) {
      photoMessage.textContent = '';
      photoMessage.hidden = true;
      photoMessage.className = 'photo-message';
      return;
    }
    photoMessage.textContent = message;
    photoMessage.hidden = false;
    photoMessage.className = isError ? 'photo-message is-error' : 'photo-message';
  }

  function setPhotoBusy(busy) {
    photoButton.disabled = Boolean(busy);
    photoButton.textContent = busy ? '写真を入れています…' : '写真を付ける';
  }

  function setFinishing(busy) {
    finishButton.disabled = Boolean(busy);
    finishButton.textContent = busy ? '保存しています…' : '書き終わった';
  }

  updatePhotos(photos);

  const root = el(
    'main',
    { className: 'screen' },
    renderTopBar(onBack),
    el('h1', { className: 'date-heading', textContent: dateText }),
    errorBox,
    textarea,
    saveStatus,
    speechPanel,
    speechFallbackPanel,
    el('div', { className: 'button-stack' }, speechButton, photoButton, finishButton),
    fileInput,
    photoMessage,
    photoCountNote,
    photoList
  );

  return {
    root,
    textarea,
    setSaveStatus,
    setSaveError,
    setSpeechState,
    setPhotoMessage,
    setPhotoBusy,
    updatePhotos,
    setFinishing
  };
}

export function renderDoneView({ date, includeYear = false, onBack, onGoHome }) {
  return el(
    'main',
    { className: 'screen' },
    renderTopBar(onBack),
    el('h1', {
      className: 'date-heading',
      textContent: formatDisplayDate(date, { includeYear })
    }),
    el(
      'section',
      { className: 'done-card' },
      el('p', {
        className: 'done-message',
        textContent: 'よく書けました。保存してあります。'
      })
    ),
    el('button', {
      type: 'button',
      className: 'btn btn-primary',
      textContent: 'はじめの画面にもどる',
      onClick: onGoHome
    })
  );
}

export function renderListView({
  groups = [],
  hasMore = false,
  onBack,
  onSelectDate,
  onLoadMore,
  onWriteToday
}) {
  const sections = [];

  if (groups.length === 0) {
    sections.push(
      el(
        'section',
        { className: 'empty-state' },
        el('p', { textContent: 'まだ日記はありません' }),
        el('button', {
          type: 'button',
          className: 'btn btn-primary',
          textContent: '今日の日記を書く',
          onClick: onWriteToday
        })
      )
    );
  } else {
    for (const group of groups) {
      const cards = group.items.map(item => {
        const previewNode = item.preview
          ? el('p', { className: 'entry-card-preview', textContent: item.preview })
          : el('p', { className: 'entry-card-preview read-muted', textContent: '（写真だけの日記）' });

        const photoNode = item.hasPhotos
          ? el('span', { className: 'entry-card-photo', textContent: `写真あり（${item.photoCount}枚）` })
          : null;

        return el(
          'button',
          {
            type: 'button',
            className: 'entry-card',
            onClick: () => onSelectDate(item.date)
          },
          el('span', {
            className: 'entry-card-date',
            textContent: formatDisplayDate(item.date, { includeYear: false })
          }),
          previewNode,
          photoNode
        );
      });

      sections.push(
        el(
          'section',
          { className: 'year-section' },
          el('h2', { className: 'year-heading', textContent: `${group.year}年` }),
          el('div', { className: 'card-list' }, ...cards)
        )
      );
    }

    if (hasMore) {
      sections.push(
        el('button', {
          type: 'button',
          className: 'btn btn-secondary',
          textContent: 'もっと前を見る',
          onClick: onLoadMore
        })
      );
    }
  }

  return el(
    'main',
    { className: 'screen' },
    renderTopBar(onBack),
    el('h1', { className: 'page-title', textContent: '前の日記を読む' }),
    ...sections
  );
}

export function renderReadView({
  date,
  entry,
  photos = [],
  getPhotoUrl,
  prevDate,
  nextDate,
  onBack,
  onPrevDate,
  onNextDate,
  onEditDate
}) {
  const hasText = Boolean(entry && typeof entry.text === 'string' && entry.text.trim().length > 0);
  const bodyNode = hasText
    ? el('div', { className: 'read-body', textContent: entry.text })
    : el('div', {
        className: 'read-body read-muted',
        textContent: photos.length > 0 ? '（この日の日記は写真だけです）' : '（この日の日記はまだありません）'
      });

  const photoNodes = photos.map(photo => renderPhotoCard(photo, getPhotoUrl, { editable: false }));

  const navButtons = [];
  if (prevDate) {
    navButtons.push(
      el('button', {
        type: 'button',
        className: 'btn btn-secondary',
        textContent: `前の日（${formatDisplayDate(prevDate, { includeYear: false })}）`,
        onClick: () => onPrevDate(prevDate)
      })
    );
  }
  if (nextDate) {
    navButtons.push(
      el('button', {
        type: 'button',
        className: 'btn btn-secondary',
        textContent: `次の日（${formatDisplayDate(nextDate, { includeYear: false })}）`,
        onClick: () => onNextDate(nextDate)
      })
    );
  }

  return el(
    'main',
    { className: 'screen' },
    renderTopBar(onBack),
    el('h1', {
      className: 'date-heading',
      textContent: formatDisplayDate(date, { includeYear: true })
    }),
    bodyNode,
    photoNodes.length > 0 ? el('section', { className: 'photo-list' }, ...photoNodes) : null,
    el(
      'div',
      { className: 'button-stack' },
      el('button', {
        type: 'button',
        className: 'btn btn-primary',
        textContent: 'この日の日記を直す',
        onClick: onEditDate
      }),
      ...navButtons
    )
  );
}

export function renderInAppBrowserView({ chromeUrl = '' } = {}) {
  return el(
    'main',
    { className: 'screen' },
    el('h1', { className: 'page-title', textContent: 'Chrome で開いてください' }),
    chromeUrl
      ? el('a', {
          className: 'btn btn-primary',
          href: chromeUrl,
          textContent: 'Chrome で開く'
        })
      : null,
    el(
      'div',
      { className: 'info-panel' },
      el('p', {
        textContent: '開かないときは、画面の右上か右下の「︙」を押して、「ほかのアプリで開く」「ブラウザで開く」を選んでください。'
      })
    )
  );
}

export function renderBackupMessageView({
  title = '日記の控え',
  message,
  isError = false,
  buttonText = 'はじめの画面へ',
  onAction
}) {
  return el(
    'main',
    { className: 'screen' },
    el('h1', { className: 'page-title', textContent: title }),
    el(
      'div',
      isError ? { className: 'alert-box', role: 'alert' } : { className: 'info-panel' },
      el('p', { textContent: message })
    ),
    el('button', {
      type: 'button',
      className: 'btn btn-primary',
      textContent: buttonText,
      onClick: onAction
    })
  );
}

export function renderBackupConfirmView({ onBack, onAccept, onDecline }) {
  const errorText = el('p', { textContent: '' });
  const errorBox = el(
    'div',
    { className: 'alert-box', role: 'alert', hidden: true },
    errorText
  );

  const acceptButton = el('button', {
    type: 'button',
    className: 'btn btn-primary',
    textContent: '預ける',
    onClick: onAccept
  });

  const declineButton = el('button', {
    type: 'button',
    className: 'btn btn-secondary',
    textContent: '今はしない',
    onClick: onDecline
  });

  function setBusy(busy) {
    const disabled = Boolean(busy);
    acceptButton.disabled = disabled;
    declineButton.disabled = disabled;
    acceptButton.textContent = disabled ? '設定しています…' : '預ける';
  }

  function setError(message) {
    if (!message) {
      errorText.textContent = '';
      errorBox.hidden = true;
      return;
    }
    errorText.textContent = message;
    errorBox.hidden = false;
  }

  const root = el(
    'main',
    { className: 'screen' },
    renderTopBar(onBack),
    el('h1', { className: 'page-title', textContent: '日記の控えを預けます' }),
    el(
      'div',
      { className: 'info-panel' },
      el('p', {
        textContent: 'スマホが壊れても日記を戻せるように、控えをネットに預けます。控えは暗号にしてから送ります。この鍵を持っている家族は、控えを開いて読むことができます。'
      })
    ),
    errorBox,
    el('div', { className: 'button-stack' }, acceptButton, declineButton)
  );

  return { root, setBusy, setError };
}

export function renderBackupReadyView({ isEmptyDevice = false, onBack, onWrite, onRestore }) {
  const restoreButton = el('button', {
    type: 'button',
    className: isEmptyDevice ? 'btn btn-primary' : 'btn btn-secondary',
    textContent: '前の日記を戻す',
    onClick: onRestore
  });

  const writeButton = el('button', {
    type: 'button',
    className: isEmptyDevice ? 'btn btn-secondary' : 'btn btn-primary',
    textContent: '日記を書く',
    onClick: onWrite
  });

  return el(
    'main',
    { className: 'screen' },
    renderTopBar(onBack),
    el('h1', { className: 'page-title', textContent: '控えの設定ができています' }),
    el(
      'div',
      { className: 'button-stack' },
      isEmptyDevice ? restoreButton : writeButton,
      isEmptyDevice ? writeButton : restoreButton
    )
  );
}

export function renderBackupRestoreView({ onBack, onStartRestore, onGoHome }) {
  const topBar = renderTopBar(onBack);
  const contentArea = el('div', { className: 'screen' });

  function clearContent() {
    while (contentArea.firstChild) {
      contentArea.removeChild(contentArea.firstChild);
    }
  }

  function setPhase(phase, payload = {}) {
    clearContent();

    if (phase === 'running') {
      topBar.hidden = true;
      contentArea.appendChild(
        el(
          'div',
          { className: 'info-panel', 'aria-live': 'polite' },
          el('p', { textContent: '戻しています。このままお待ちください。' })
        )
      );
      contentArea.appendChild(
        el('button', {
          type: 'button',
          className: 'btn btn-primary',
          textContent: '戻しています…',
          disabled: true
        })
      );
      return;
    }

    topBar.hidden = false;

    if (phase === 'done') {
      const notes = Array.isArray(payload.notes) ? payload.notes : [];
      contentArea.appendChild(
        el(
          'div',
          { className: 'info-panel', 'aria-live': 'polite' },
          el('p', { textContent: payload.headline || '' }),
          ...notes.map(note => el('p', { textContent: note }))
        )
      );
      contentArea.appendChild(
        el(
          'div',
          { className: 'button-stack' },
          el('button', {
            type: 'button',
            className: 'btn btn-primary',
            textContent: 'はじめの画面へ',
            onClick: onGoHome
          }),
          payload.hasFailures
            ? el('button', {
                type: 'button',
                className: 'btn btn-secondary',
                textContent: 'もう一度試す',
                onClick: onStartRestore
              })
            : null
        )
      );
      return;
    }

    if (phase === 'error') {
      contentArea.appendChild(
        el(
          'div',
          { className: 'alert-box', role: 'alert' },
          el('p', {
            textContent: payload.message || '通信ができず、控えを戻せませんでした。今ある日記は消えていません。電波の良いところで、もう一度お試しください。'
          })
        )
      );
      contentArea.appendChild(
        el(
          'div',
          { className: 'button-stack' },
          el('button', {
            type: 'button',
            className: 'btn btn-primary',
            textContent: 'もう一度試す',
            onClick: onStartRestore
          }),
          el('button', {
            type: 'button',
            className: 'btn btn-secondary',
            textContent: 'はじめの画面へ',
            onClick: onGoHome
          })
        )
      );
      return;
    }

    contentArea.appendChild(
      el(
        'div',
        { className: 'info-panel' },
        el('p', { textContent: 'ネットの控えから日記を戻します。今ある日記は消えません。' })
      )
    );
    contentArea.appendChild(
      el('button', {
        type: 'button',
        className: 'btn btn-primary',
        textContent: '戻す',
        onClick: onStartRestore
      })
    );
  }

  setPhase('confirm');

  const root = el(
    'main',
    { className: 'screen' },
    topBar,
    el('h1', { className: 'page-title', textContent: '前の日記を戻す' }),
    contentArea
  );

  return { root, setPhase };
}
