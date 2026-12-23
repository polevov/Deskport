import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowUp,
  Download,
  File as FileIcon,
  Folder,
  FolderPlus,
  Home,
  RefreshCw,
  ShieldCheck,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { api } from '../lib/api.ts';
import type { Device, RemoteFileEntry, SftpSessionInfo } from '../types.ts';

interface FileTransferModalProps {
  device: Device | null;
  onClose: () => void;
  onNotify?: (msg: string) => void;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} Б`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} КБ`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} ГБ`;
}

function formatDate(iso: string): string {
  if (!iso) return '—';
  try {
    return new Date(iso).toLocaleString('ru-RU', {
      day: '2-digit',
      month: '2-digit',
      year: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '—';
  }
}

function parentPath(p: string): string {
  const clean = p.replace(/\/+$/, '');
  if (!clean || clean === '/' || clean === '.') return '/';
  const idx = clean.lastIndexOf('/');
  return idx <= 0 ? '/' : clean.slice(0, idx);
}

export function FileTransferModal({
  device,
  onClose,
  onNotify,
}: FileTransferModalProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [session, setSession] = useState<SftpSessionInfo | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [loadingList, setLoadingList] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Auth form
  const [sshUser, setSshUser] = useState('');
  const [sshPort, setSshPort] = useState('22');
  const [authMode, setAuthMode] = useState<'password' | 'key'>('password');
  const [password, setPassword] = useState('');
  const [privateKey, setPrivateKey] = useState('');
  const [passphrase, setPassphrase] = useState('');

  // Explorer state
  const [currentPath, setCurrentPath] = useState('/');
  const [entries, setEntries] = useState<RemoteFileEntry[]>([]);
  const [mkdirOpen, setMkdirOpen] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [confirmDelete, setConfirmDelete] = useState<RemoteFileEntry | null>(null);

  const flashNotice = useCallback((msg: string) => {
    setNotice(msg);
    onNotify?.(msg);
    window.setTimeout(() => setNotice((prev) => (prev === msg ? null : prev)), 2600);
  }, [onNotify]);

  // Reset when device changes
  useEffect(() => {
    if (!device) return;
    setSession(null);
    setEntries([]);
    setError(null);
    setNotice(null);
    setPassword('');
    setPrivateKey('');
    setPassphrase('');
    setMkdirOpen(false);
    setConfirmDelete(null);
    setSshUser(device.os.toLowerCase().includes('windows') ? 'Administrator' : 'root');
    setSshPort('22');
  }, [device]);

  const loadDirectory = useCallback(async (sessId: string, dirPath: string) => {
    setLoadingList(true);
    setError(null);
    try {
      const res = await api.listRemoteFiles(sessId, dirPath);
      setCurrentPath(res.path);
      setEntries(res.entries);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось прочитать каталог.');
    } finally {
      setLoadingList(false);
    }
  }, []);

  async function handleConnect(e: React.FormEvent) {
    e.preventDefault();
    if (!device) return;
    setConnecting(true);
    setError(null);
    try {
      const info = await api.openSftpSession({
        deviceId: device.id,
        username: sshUser.trim(),
        port: Number(sshPort) || 22,
        ...(authMode === 'password'
          ? { password }
          : { privateKey: privateKey.trim(), passphrase: passphrase || undefined }),
      });
      setPassword('');
      setPassphrase('');
      setSession(info);
      await loadDirectory(info.sessionId, info.homeDir || '/');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось подключиться по SFTP.');
    } finally {
      setConnecting(false);
    }
  }

  async function handleUploadFiles(fileList: FileList | null) {
    if (!session || !fileList || fileList.length === 0) return;
    setUploading(true);
    setError(null);
    try {
      let okCount = 0;
      for (const file of Array.from(fileList)) {
        await api.uploadRemoteFile(session.sessionId, currentPath, file);
        okCount += 1;
      }
      flashNotice(`Загружено файлов: ${okCount}`);
      await loadDirectory(session.sessionId, currentPath);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Ошибка загрузки файла.');
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  }

  async function handleCreateFolder(e: React.FormEvent) {
    e.preventDefault();
    if (!session || !newFolderName.trim()) return;
    try {
      await api.mkdirRemote(session.sessionId, currentPath, newFolderName.trim());
      setNewFolderName('');
      setMkdirOpen(false);
      flashNotice('Каталог создан');
      await loadDirectory(session.sessionId, currentPath);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось создать каталог.');
    }
  }

  async function handleDeleteConfirmed() {
    if (!session || !confirmDelete) return;
    try {
      await api.deleteRemoteFile(session.sessionId, confirmDelete.path, confirmDelete.isDir);
      flashNotice(`Удалено: ${confirmDelete.name}`);
      setConfirmDelete(null);
      await loadDirectory(session.sessionId, currentPath);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось удалить объект.');
      setConfirmDelete(null);
    }
  }

  function handleDownload(entry: RemoteFileEntry) {
    if (!session || entry.isDir) return;
    const url = api.getRemoteFileDownloadUrl(session.sessionId, entry.path);
    const link = document.createElement('a');
    link.href = url;
    link.download = entry.name;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  }

  async function handleClose() {
    if (session) {
      await api.closeSftpSession(session.sessionId).catch(() => {});
      setSession(null);
    }
    onClose();
  }

  if (!device) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#0c1f38]/65 p-4"
      role="dialog"
      aria-modal="true"
      aria-label={`Передача файлов ${device.hostname}`}
    >
      <div className="flex max-h-[88vh] w-full max-w-4xl flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-2xl">
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between border-b border-[#193254] bg-[#0c1f38] px-5 py-3.5 text-white">
          <div className="min-w-0">
            <h2 className="truncate text-sm font-semibold">
              Передача файлов (SFTP) · {device.hostname}
            </h2>
            <p className="font-mono text-[11px] text-slate-300 tabular-nums">
              {device.ipAddress}:{session?.sshPort ?? (sshPort || '22')}
              {session ? ` · ${session.sshUser}` : ''}
            </p>
          </div>
          <button
            type="button"
            onClick={handleClose}
            className="flex h-8 w-8 items-center justify-center rounded-md text-slate-300 hover:bg-[#193254] hover:text-white"
            aria-label="Закрыть менеджер файлов"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        {!session ? (
          <form onSubmit={handleConnect} className="space-y-4 p-6 max-w-md mx-auto w-full">
            <div>
              <h3 className="text-sm font-semibold text-slate-900">
                Подключение по SFTP
              </h3>
              <p className="mt-1 text-xs text-slate-500">
                Доступ выполняется напрямую из сервера Дескпорт к {device.ipAddress} после проверки права «Передача файлов» в матрице доступа.
              </p>
            </div>

            {error && (
              <div className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-700">
                {error}
              </div>
            )}

            <div className="grid grid-cols-3 gap-3">
              <div className="col-span-2">
                <label className="block text-xs font-medium text-slate-700">
                  Пользователь SSH/SFTP
                </label>
                <input
                  type="text"
                  required
                  value={sshUser}
                  onChange={(e) => setSshUser(e.target.value)}
                  className="mt-1 h-9 w-full rounded-lg border border-slate-200 px-3 font-mono text-xs text-slate-900 focus:border-[#0052a5] focus:outline-none"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700">
                  Порт
                </label>
                <input
                  type="number"
                  min={1}
                  max={65535}
                  value={sshPort}
                  onChange={(e) => setSshPort(e.target.value)}
                  className="mt-1 h-9 w-full rounded-lg border border-slate-200 px-3 font-mono text-xs text-slate-900 focus:border-[#0052a5] focus:outline-none tabular-nums"
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-1 rounded-lg bg-slate-100 p-1">
              <button
                type="button"
                onClick={() => setAuthMode('password')}
                className={`rounded-md py-1.5 text-xs font-medium ${
                  authMode === 'password'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600'
                }`}
              >
                Пароль
              </button>
              <button
                type="button"
                onClick={() => setAuthMode('key')}
                className={`rounded-md py-1.5 text-xs font-medium ${
                  authMode === 'key'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600'
                }`}
              >
                SSH-ключ
              </button>
            </div>

            {authMode === 'password' ? (
              <div>
                <label className="block text-xs font-medium text-slate-700">
                  Пароль
                </label>
                <input
                  type="password"
                  autoComplete="new-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="mt-1 h-9 w-full rounded-lg border border-slate-200 px-3 text-xs text-slate-900 focus:border-[#0052a5] focus:outline-none"
                />
              </div>
            ) : (
              <div className="space-y-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700">
                    Приватный ключ (OpenSSH / PEM)
                  </label>
                  <textarea
                    rows={4}
                    value={privateKey}
                    onChange={(e) => setPrivateKey(e.target.value)}
                    placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
                    className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 font-mono text-[11px] text-slate-900 focus:border-[#0052a5] focus:outline-none"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700">
                    Passphrase (необязательно)
                  </label>
                  <input
                    type="password"
                    value={passphrase}
                    onChange={(e) => setPassphrase(e.target.value)}
                    className="mt-1 h-9 w-full rounded-lg border border-slate-200 px-3 text-xs text-slate-900 focus:border-[#0052a5] focus:outline-none"
                  />
                </div>
              </div>
            )}

            <div className="flex items-start gap-2 rounded-lg border border-slate-200 bg-slate-50 p-2.5 text-[11px] text-slate-600">
              <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-emerald-600 mt-0.5" />
              <span>Пароль или ключ используется только в памяти на время активной передачи файлов и не сохраняется в БД.</span>
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={handleClose}
                className="rounded-lg border border-slate-200 px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                Отмена
              </button>
              <button
                type="submit"
                disabled={connecting}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[#0052a5] px-4 py-2 text-xs font-medium text-white hover:bg-[#003d7d] disabled:opacity-50"
              >
                {connecting ? (
                  <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Folder className="h-3.5 w-3.5" />
                )}
                {connecting ? 'Подключение...' : 'Открыть файлы'}
              </button>
            </div>
          </form>
        ) : (
          <div
            className="flex flex-1 flex-col overflow-hidden"
            onDragOver={(e) => {
              e.preventDefault();
              setDragOver(true);
            }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragOver(false);
              void handleUploadFiles(e.dataTransfer.files);
            }}
          >
            {/* Path & Action Toolbar */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-50 px-4 py-2.5">
              <div className="flex min-w-0 flex-1 items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => loadDirectory(session.sessionId, session.homeDir || '/')}
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-slate-200 bg-white text-slate-600 hover:bg-slate-100"
                  title="Домашний каталог"
                >
                  <Home className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => loadDirectory(session.sessionId, parentPath(currentPath))}
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-slate-200 bg-white text-slate-600 hover:bg-slate-100"
                  title="На уровень выше"
                >
                  <ArrowUp className="h-3.5 w-3.5" />
                </button>
                <input
                  type="text"
                  value={currentPath}
                  onChange={(e) => setCurrentPath(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      void loadDirectory(session.sessionId, currentPath);
                    }
                  }}
                  className="h-8 min-w-0 flex-1 rounded-md border border-slate-200 bg-white px-2.5 font-mono text-xs text-slate-800 focus:border-[#0052a5] focus:outline-none"
                />
                <button
                  type="button"
                  onClick={() => loadDirectory(session.sessionId, currentPath)}
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-slate-200 bg-white text-slate-600 hover:bg-slate-100"
                  title="Обновить"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${loadingList ? 'animate-spin' : ''}`} />
                </button>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => setMkdirOpen((v) => !v)}
                  className="inline-flex h-8 items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-100"
                >
                  <FolderPlus className="h-3.5 w-3.5" />
                  Папка
                </button>
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  className="hidden"
                  onChange={(e) => void handleUploadFiles(e.target.files)}
                />
                <button
                  type="button"
                  disabled={uploading}
                  onClick={() => fileInputRef.current?.click()}
                  className="inline-flex h-8 items-center gap-1.5 rounded-md bg-[#0052a5] px-3 text-xs font-medium text-white hover:bg-[#003d7d] disabled:opacity-50"
                >
                  <Upload className="h-3.5 w-3.5" />
                  {uploading ? 'Загрузка...' : 'Загрузить файл'}
                </button>
              </div>
            </div>

            {mkdirOpen && (
              <form
                onSubmit={handleCreateFolder}
                className="flex items-center gap-2 border-b border-slate-200 bg-[#eef4fb] px-4 py-2"
              >
                <input
                  type="text"
                  autoFocus
                  value={newFolderName}
                  onChange={(e) => setNewFolderName(e.target.value)}
                  placeholder="Имя новой папки..."
                  className="h-8 flex-1 rounded-md border border-[#c7dcf5] bg-white px-2.5 text-xs focus:border-[#0052a5] focus:outline-none"
                />
                <button
                  type="submit"
                  className="h-8 rounded-md bg-[#0052a5] px-3 text-xs font-medium text-white hover:bg-[#003d7d]"
                >
                  Создать
                </button>
                <button
                  type="button"
                  onClick={() => setMkdirOpen(false)}
                  className="h-8 rounded-md border border-slate-200 bg-white px-2.5 text-xs text-slate-600"
                >
                  Отмена
                </button>
              </form>
            )}

            {error && (
              <div className="border-b border-red-200 bg-red-50 px-4 py-2 text-xs text-red-700">
                {error}
              </div>
            )}

            {notice && (
              <div className="border-b border-emerald-200 bg-emerald-50 px-4 py-2 text-xs text-emerald-700">
                {notice}
              </div>
            )}

            {confirmDelete && (
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-200 bg-amber-50 px-4 py-2 text-xs text-amber-900">
                <span>
                  Удалить {confirmDelete.isDir ? 'папку' : 'файл'}{' '}
                  <strong className="font-mono">{confirmDelete.name}</strong>?
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={handleDeleteConfirmed}
                    className="rounded bg-red-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-red-700"
                  >
                    Удалить
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmDelete(null)}
                    className="rounded border border-slate-300 bg-white px-2.5 py-1 text-xs text-slate-700"
                  >
                    Отмена
                  </button>
                </div>
              </div>
            )}

            {/* File list */}
            <div
              className={`relative flex-1 overflow-auto ${
                dragOver ? 'ring-2 ring-inset ring-[#0052a5] bg-[#eef4fb]/60' : ''
              }`}
            >
              {dragOver && (
                <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center bg-[#0052a5]/10 text-sm font-semibold text-[#0052a5]">
                  Отпустите файлы для загрузки в {currentPath}
                </div>
              )}

              <table className="w-full text-left text-xs">
                <thead className="sticky top-0 border-b border-slate-200 bg-white text-slate-500">
                  <tr>
                    <th className="px-4 py-2.5 font-medium">Имя</th>
                    <th className="px-3 py-2.5 font-medium text-right">Размер</th>
                    <th className="px-3 py-2.5 font-medium hidden sm:table-cell">Права</th>
                    <th className="px-3 py-2.5 font-medium hidden md:table-cell">Изменён</th>
                    <th className="px-4 py-2.5 font-medium text-right">Действия</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {entries.map((entry) => (
                    <tr key={entry.path} className="hover:bg-slate-50">
                      <td className="px-4 py-2">
                        {entry.isDir ? (
                          <button
                            type="button"
                            onClick={() => void loadDirectory(session.sessionId, entry.path)}
                            className="inline-flex items-center gap-2 font-medium text-[#0052a5] hover:underline"
                          >
                            <Folder className="h-4 w-4 text-amber-500 shrink-0" />
                            <span className="truncate max-w-xs">{entry.name}</span>
                          </button>
                        ) : (
                          <span className="inline-flex items-center gap-2 text-slate-800">
                            <FileIcon className="h-4 w-4 text-slate-400 shrink-0" />
                            <span className="truncate max-w-xs">{entry.name}</span>
                          </span>
                        )}
                      </td>
                      <td className="px-3 py-2 text-right font-mono text-slate-600 tabular-nums whitespace-nowrap">
                        {entry.isDir ? '—' : formatSize(entry.size)}
                      </td>
                      <td className="px-3 py-2 font-mono text-slate-500 hidden sm:table-cell whitespace-nowrap">
                        {entry.permissions}
                      </td>
                      <td className="px-3 py-2 font-mono text-slate-500 hidden md:table-cell tabular-nums whitespace-nowrap">
                        {formatDate(entry.modifiedAt)}
                      </td>
                      <td className="px-4 py-2 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1">
                          {!entry.isDir && (
                            <button
                              type="button"
                              onClick={() => handleDownload(entry)}
                              className="inline-flex h-7 w-7 items-center justify-center rounded text-slate-500 hover:bg-slate-200/60 hover:text-[#0052a5]"
                              title={`Скачать ${entry.name}`}
                            >
                              <Download className="h-3.5 w-3.5" />
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => setConfirmDelete(entry)}
                            className="inline-flex h-7 w-7 items-center justify-center rounded text-slate-500 hover:bg-red-50 hover:text-red-600"
                            title={`Удалить ${entry.name}`}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                  {!loadingList && entries.length === 0 && (
                    <tr>
                      <td colSpan={5} className="px-4 py-10 text-center text-slate-400">
                        Каталог пуст. Перетащите файлы сюда или нажмите «Загрузить файл».
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>

            <div className="flex shrink-0 items-center justify-between border-t border-slate-200 bg-slate-50 px-4 py-2 text-[11px] text-slate-500">
              <span>Объектов: {entries.length} · макс. размер загрузки 50 МБ</span>
              <span>Поддерживается drag-and-drop</span>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
