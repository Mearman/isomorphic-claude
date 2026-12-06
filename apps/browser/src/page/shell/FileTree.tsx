import { useEffect, useId, useRef, useState, type ReactElement } from "react";
import {
  Badge,
  Code,
  Collapse,
  Divider,
  FileButton,
  Group,
  Paper,
  Stack,
  Text,
  Textarea,
  TextInput,
  UnstyledButton,
} from "@mantine/core";
import type { Files } from "claude-runtime/host/protocol.ts";
import { Button } from "../controls/Button.tsx";
import * as styles from "../page.css.ts";

/** The prefix of the paths the page shows: the CLI's working directory. */
const WORK_PREFIX = "/work/";
/** Maximum height of each file preview before scrolling internally. */
const FILE_MAX_HEIGHT = 220;
/** Vertical padding around each file path header. */
const PATH_PADDING_Y = 4;
/** Maximum file count for which cards start expanded by default unless modified. */
const DEFAULT_EXPAND_MAX_FILES = 5;
/** Spacing between elements inside a file card header. */
const HEADER_GAP = 6;
/** Spacing between compact action buttons in a file card header. */
const ACTION_GAP = 4;
/** Minimum visible rows for file content editors. */
const EDIT_MIN_ROWS = 3;
/** Maximum visible rows for file content editors before scrolling. */
const EDIT_MAX_ROWS = 12;
/** Duration in milliseconds before a copied label resets back to Copy. */
const COPY_RESET_MS = 2000;

/** The properties of a {@link FileTree}. */
export interface FileTreeProps {
  readonly files: Files;
  /** Paths changed or created since the previous snapshot, marked and expanded by default. */
  readonly modifiedPaths?: ReadonlySet<string>;
  /** Enables creating, uploading, editing, and deleting files under `/work`. */
  readonly editable?: boolean;
  /** Saves a new or edited file at `path` with `content`. */
  readonly onSaveFile?: (path: string, content: string) => void;
  /** Deletes the file at `path`. */
  readonly onDeleteFile?: (path: string) => void;
}

/** Normalises a user-entered file name or path into a safe `/work/...` path, or `null` when invalid. */
function normalizeWorkPath(rawPath: string): string | null {
  const trimmed = rawPath.trim();
  if (trimmed === "") return null;
  const withoutPrefix = trimmed.startsWith(WORK_PREFIX)
    ? trimmed.slice(WORK_PREFIX.length)
    : trimmed.replace(/^\/+/u, "");
  const segments = withoutPrefix.split("/").filter((part) => part !== "" && part !== ".");
  if (segments.length === 0 || segments.some((part) => part === "..")) return null;

  return `${WORK_PREFIX}${segments.join("/")}`;
}

/** Triggers a client-side download of `content` named from the basename of `path`. */
function downloadFile(path: string, content: string): void {
  if (typeof URL.createObjectURL !== "function") return;
  const fileName = path.split("/").pop() ?? "file.txt";
  const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  anchor.click();
  if (typeof URL.revokeObjectURL === "function") URL.revokeObjectURL(url);
}

interface FileCardProps {
  readonly path: string;
  readonly text: string;
  readonly modified: boolean;
  readonly expanded: boolean;
  readonly editable: boolean;
  readonly onToggle: () => void;
  readonly onEnsureExpanded: () => void;
  readonly onSaveFile?: (path: string, content: string) => void;
  readonly onDeleteFile?: (path: string) => void;
}

/** One collapsible `/work` file card with Copy, Download, and optional inline Edit/Delete actions. */
function FileCard({
  path,
  text,
  modified,
  expanded,
  editable,
  onToggle,
  onEnsureExpanded,
  onSaveFile,
  onDeleteFile,
}: FileCardProps): ReactElement {
  const panelId = useId();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(text);
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    };
  }, []);

  const isEditing = editable && editing;

  const copyContent = (): void => {
    const clipboard: Clipboard | undefined =
      typeof navigator === "undefined" ? undefined : navigator.clipboard;
    if (clipboard === undefined) return;
    void Promise.resolve(clipboard.writeText(text)).then(
      () => {
        setCopied(true);
        if (timerRef.current !== null) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => {
          setCopied(false);
        }, COPY_RESET_MS);
      },
      () => undefined,
    );
  };

  return (
    <Paper withBorder radius="md">
      <Group
        justify="space-between"
        align="center"
        gap={HEADER_GAP}
        px="xs"
        py={PATH_PADDING_Y}
        wrap="wrap"
      >
        <UnstyledButton
          aria-label={modified ? `${path} (modified)` : path}
          aria-expanded={expanded}
          aria-controls={panelId}
          miw={0}
          flex="1 1 auto"
          onClick={onToggle}
        >
          <Group gap={HEADER_GAP} align="center" wrap="nowrap" miw={0}>
            <Text span ff="monospace" fz="xs" c="dimmed" aria-hidden="true">
              {expanded ? "▾" : "▸"}
            </Text>
            <Text span ff="monospace" fz="xs" c="dimmed" className={styles.wrapAnywhere}>
              {path}
            </Text>
            {modified ? (
              <Badge size="xs" variant="light" color="terracotta" radius="sm" flex="0 0 auto">
                modified
              </Badge>
            ) : null}
          </Group>
        </UnstyledButton>
        <Group gap={ACTION_GAP} align="center" wrap="nowrap" flex="0 0 auto">
          <Button
            size="compact-xs"
            variant="plain"
            aria-label={copied ? `Copied ${path}` : `Copy ${path}`}
            onClick={copyContent}
          >
            {copied ? "Copied" : "Copy"}
          </Button>
          <Button
            size="compact-xs"
            variant="plain"
            aria-label={`Download ${path}`}
            onClick={() => {
              downloadFile(path, text);
            }}
          >
            Download
          </Button>
          {editable ? (
            <>
              <Button
                size="compact-xs"
                variant="plain"
                aria-label={`Edit ${path}`}
                onClick={() => {
                  setDraft(text);
                  setEditing(true);
                  onEnsureExpanded();
                }}
              >
                Edit
              </Button>
              <Button
                size="compact-xs"
                variant="plain"
                aria-label={`Delete ${path}`}
                onClick={() => {
                  onDeleteFile?.(path);
                }}
              >
                Delete
              </Button>
            </>
          ) : null}
        </Group>
      </Group>
      <Collapse
        id={panelId}
        expanded={expanded}
        keepMounted
        keepMountedMode="display-none"
        transitionDuration={0}
      >
        <Divider />
        {isEditing ? (
          <Stack gap="xs" p="xs">
            <Textarea
              aria-label={`Edit content of ${path}`}
              value={draft}
              onChange={(event) => {
                setDraft(event.currentTarget.value);
              }}
              autosize
              minRows={EDIT_MIN_ROWS}
              maxRows={EDIT_MAX_ROWS}
              ff="monospace"
              size="xs"
            />
            <Group gap="xs" justify="flex-end">
              <Button
                size="xs"
                variant="plain"
                onClick={() => {
                  setEditing(false);
                }}
              >
                Cancel
              </Button>
              <Button
                size="xs"
                variant="primary"
                onClick={() => {
                  onSaveFile?.(path, draft);
                  setEditing(false);
                }}
              >
                Save
              </Button>
            </Group>
          </Stack>
        ) : (
          <Code block mah={FILE_MAX_HEIGHT} bg="transparent">
            {text}
          </Code>
        )}
      </Collapse>
    </Paper>
  );
}

/** Inline form for creating a new file inside `/work`. */
function NewFileForm({
  onSave,
  onCancel,
}: Readonly<{
  onSave: (path: string, content: string) => void;
  onCancel: () => void;
}>): ReactElement {
  const [rawPath, setRawPath] = useState("");
  const [content, setContent] = useState("");
  const targetPath = normalizeWorkPath(rawPath);

  return (
    <Paper withBorder radius="md" p="xs">
      <Stack gap="xs">
        <TextInput
          size="xs"
          ff="monospace"
          aria-label="New file path"
          placeholder="/work/notes.txt"
          value={rawPath}
          onChange={(event) => {
            setRawPath(event.currentTarget.value);
          }}
        />
        <Textarea
          size="xs"
          ff="monospace"
          autosize
          minRows={EDIT_MIN_ROWS}
          maxRows={EDIT_MAX_ROWS}
          aria-label="New file content"
          placeholder="File content"
          value={content}
          onChange={(event) => {
            setContent(event.currentTarget.value);
          }}
        />
        <Group gap="xs" justify="flex-end">
          <Button size="xs" variant="plain" onClick={onCancel}>
            Cancel
          </Button>
          <Button
            size="xs"
            variant="primary"
            disabled={targetPath === null}
            onClick={() => {
              if (targetPath === null) return;
              onSave(targetPath, content);
            }}
          >
            Create
          </Button>
        </Group>
      </Stack>
    </Paper>
  );
}

/** The files under /work with their content. The CLI's own records, which the page keeps for resuming, are not listed. */
export function FileTree({
  files,
  modifiedPaths,
  editable = false,
  onSaveFile,
  onDeleteFile,
}: FileTreeProps): ReactElement {
  const shown = Object.entries(files)
    .filter(([path]) => path.startsWith(WORK_PREFIX))
    .sort(([left], [right]) => left.localeCompare(right));
  const [overrides, setOverrides] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const [creating, setCreating] = useState(false);
  const resetUploadRef = useRef<() => void>(null);

  const countLabel = `${String(shown.length)} ${shown.length === 1 ? "file" : "files"}`;
  const showNewForm = editable && creating;

  const setExpandedState = (path: string, expanded: boolean): void => {
    setOverrides((previous) => {
      const next = new Map(previous);
      next.set(path, expanded);

      return next;
    });
  };

  const handleUpload = async (picked: readonly File[]): Promise<void> => {
    await Promise.all(
      picked.map(async (file) => {
        const content = await file.text();
        onSaveFile?.(`${WORK_PREFIX}${file.name}`, content);
      }),
    );
    resetUploadRef.current?.();
  };

  return (
    <Stack id="files" gap="xs">
      <Group justify="space-between" align="center" gap="xs" wrap="wrap">
        <Text size="xs" c="dimmed">
          {countLabel}
        </Text>
        {editable ? (
          <Group gap={ACTION_GAP} align="center" wrap="nowrap">
            <Button
              size="compact-xs"
              variant="plain"
              onClick={() => {
                setCreating((prev) => !prev);
              }}
            >
              + New file
            </Button>
            <FileButton
              multiple
              resetRef={resetUploadRef}
              onChange={(picked) => {
                void handleUpload(picked);
              }}
              inputProps={{ "aria-label": "Upload files" }}
            >
              {(props) => (
                <Button {...props} size="compact-xs" variant="plain">
                  Upload
                </Button>
              )}
            </FileButton>
          </Group>
        ) : null}
      </Group>
      {showNewForm ? (
        <NewFileForm
          onSave={(path, content) => {
            onSaveFile?.(path, content);
            setExpandedState(path, true);
            setCreating(false);
          }}
          onCancel={() => {
            setCreating(false);
          }}
        />
      ) : null}
      {shown.map(([path, text]) => {
        const modified = modifiedPaths?.has(path) ?? false;
        const defaultExpanded = shown.length <= DEFAULT_EXPAND_MAX_FILES || modified;
        const expanded = overrides.get(path) ?? defaultExpanded;

        return (
          <FileCard
            key={path}
            path={path}
            text={text}
            modified={modified}
            expanded={expanded}
            editable={editable}
            onToggle={() => {
              setExpandedState(path, !expanded);
            }}
            onEnsureExpanded={() => {
              setExpandedState(path, true);
            }}
            {...(onSaveFile === undefined ? {} : { onSaveFile })}
            {...(onDeleteFile === undefined ? {} : { onDeleteFile })}
          />
        );
      })}
    </Stack>
  );
}
