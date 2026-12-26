import { useState, useRef } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Badge } from "@/components/ui/badge";
import { Paperclip, Trash2, Loader2, FolderOpen, Plus, CheckCircle2, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { Skeleton } from "@/components/ui/skeleton";
import { apiRequest } from "@/lib/queryClient";
import { okOrThrow } from "@/lib/fetch-honesty";
import { useToast } from "@/hooks/use-toast";
import { checkPaxFiles, readAsDataURL } from "@/lib/pax-turn";
import { PAX_DOCUMENT_ACCEPT } from "@shared/pax/attachments";
import { Verbs } from "@/lib/labels";

interface PaxProject {
  id: number;
  name: string;
  description: string | null;
  fileCount: number;
  isActive: boolean;
  createdAt: string;
}

interface PaxProjectFile {
  id: number;
  projectId: number;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  uploadedAt: string;
}

function fmtBytes(b: number): string {
  if (b < 1024) return `${b} B`;
  if (b < 1048576) return `${(b / 1024).toFixed(0)} KB`;
  return `${(b / 1048576).toFixed(1)} MB`;
}

interface PaxProjectPanelProps {
  open: boolean;
  onClose: () => void;
  activeProjectId: number | null;
  onSelectProject: (projectId: number | null) => void;
}

export function PaxProjectPanel({ open, onClose, activeProjectId, onSelectProject }: PaxProjectPanelProps) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const [selectedProject, setSelectedProject] = useState<number | null>(activeProjectId);
  const [newProjectName, setNewProjectName] = useState("");
  const [creating, setCreating] = useState(false);
  const [uploadingFor, setUploadingFor] = useState<number | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // A failed read is not "no projects" (DEFECT-0160).
  const { data: projects = [], isLoading, isError, refetch } = useQuery<PaxProject[]>({
    queryKey: ["/api/ai/projects"],
    queryFn: async () => {
      const r = await okOrThrow(await fetch("/api/ai/projects", { credentials: "include" }));
      return r.json();
    },
    enabled: open,
  });

  const { data: projectFiles = [], isError: projectFilesError } = useQuery<PaxProjectFile[]>({
    queryKey: ["/api/ai/projects", selectedProject, "files"],
    queryFn: async () => {
      const r = await okOrThrow(await fetch(`/api/ai/projects/${selectedProject}/files`, { credentials: "include" }));
      return r.json();
    },
    enabled: open && selectedProject != null,
  });

  // Each mutation below discarded its response. react-query cannot tell a 403
  // from a 204 when the mutationFn resolves either way, so onSuccess ran and
  // the UI reported an effect that had not happened. createMutation was worse
  // still: it parsed the ERROR body as a project and handed `proj.id` —
  // undefined — to setSelectedProject.
  //
  // apiRequest throws on a non-OK status, so failure reaches onError.
  const failed = (what: string) => (err: Error) =>
    toast({
      title: what,
      description: err.message || "Try again in a moment.",
      variant: "destructive",
    });

  const createMutation = useMutation({
    mutationFn: async (name: string) => {
      const r = await apiRequest("POST", "/api/ai/projects", { name });
      return r.json();
    },
    onSuccess: (proj) => {
      qc.invalidateQueries({ queryKey: ["/api/ai/projects"] });
      setSelectedProject(proj.id);
      setNewProjectName("");
      setCreating(false);
    },
    onError: failed("Couldn't create that project"),
  });

  const deleteMutation = useMutation({
    mutationFn: async (id: number) => {
      await apiRequest("DELETE", `/api/ai/projects/${id}`);
    },
    onSuccess: (_, id) => {
      qc.invalidateQueries({ queryKey: ["/api/ai/projects"] });
      if (selectedProject === id) setSelectedProject(null);
      if (activeProjectId === id) onSelectProject(null);
    },
    onError: failed("Couldn't delete that project"),
  });

  const deleteFileMutation = useMutation({
    mutationFn: async ({ projectId, fileId }: { projectId: number; fileId: number }) => {
      await apiRequest("DELETE", `/api/ai/projects/${projectId}/files/${fileId}`);
    },
    onSuccess: (_, { projectId }) => {
      qc.invalidateQueries({ queryKey: ["/api/ai/projects", projectId, "files"] });
      qc.invalidateQueries({ queryKey: ["/api/ai/projects"] });
    },
    onError: failed("Couldn't remove that file"),
  });

  const uploadFile = async (projectId: number, file: File) => {
    setUploadingFor(projectId);
    try {
      const content = await readAsDataURL(file);
      await apiRequest("POST", `/api/ai/projects/${projectId}/files`, {
        fileName: file.name,
        content,
        mimeType: file.type,
        sizeBytes: file.size,
      });
      qc.invalidateQueries({ queryKey: ["/api/ai/projects", projectId, "files"] });
      qc.invalidateQueries({ queryKey: ["/api/ai/projects"] });
    } catch (err) {
      failed("Couldn't add that file")(err as Error);
    } finally {
      setUploadingFor(null);
    }
  };

  /** Upload the files Pax can read; say in one message why the rest were not. */
  const uploadFiles = (projectId: number, picked: File[]) => {
    const accepted: File[] = [];
    const refused: string[] = [];
    for (const file of picked) {
      const checked = checkPaxFiles([file], { maxFiles: 1, pictures: false });
      accepted.push(...checked.accepted);
      refused.push(...checked.refused);
    }
    accepted.forEach((file) => uploadFile(projectId, file));
    if (refused.length > 0) {
      toast({ title: "Not added", description: refused.join(" "), variant: "destructive" });
    }
  };

  const currentProject = projects.find((p) => p.id === selectedProject);

  return (
    <Sheet open={open} onOpenChange={(v) => { if (!v) onClose(); }}>
      <SheetContent side="right" className="w-[340px] sm:w-[380px] p-0 flex flex-col">
        <SheetHeader className="px-4 py-3 border-b flex-shrink-0">
          <SheetTitle className="flex items-center gap-2 text-sm">
            <FolderOpen className="w-4 h-4 text-primary" />
            Pax Projects
          </SheetTitle>
          <p className="text-caption text-muted-foreground">
            Scoped workspaces with files and notes. Active project context is always included in Pax's responses.
          </p>
        </SheetHeader>

        <div className="flex-1 overflow-y-auto">
          {/* Project list */}
          <div className="px-4 pt-3 pb-2 border-b">
            <div className="flex items-center justify-between mb-2">
              <p className="text-caption font-medium text-muted-foreground uppercase tracking-wide">Projects</p>
              <Button size="sm" variant="ghost" className="h-6 text-caption px-2" onClick={() => setCreating(true)}>
                <Plus className="w-3 h-3 mr-1" /> New
              </Button>
            </div>

            {creating && (
              <div className="flex gap-1.5 mb-2">
                <Input
                  autoFocus
                  aria-label="New project name"
                  placeholder="Project name…"
                  value={newProjectName}
                  onChange={(e) => setNewProjectName(e.target.value)}
                  className="h-7 text-xs"
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && newProjectName.trim()) createMutation.mutate(newProjectName.trim());
                    if (e.key === "Escape") { setCreating(false); setNewProjectName(""); }
                  }}
                />
                <Button
                  size="sm"
                  className="h-7 text-xs px-2"
                  onClick={() => { if (newProjectName.trim()) createMutation.mutate(newProjectName.trim()); }}
                  disabled={!newProjectName.trim() || createMutation.isPending}
                >
                  {Verbs.CREATE}
                </Button>
              </div>
            )}

            {isLoading && (
              <div role="status" aria-busy="true" aria-live="polite" className="space-y-1">
                <span className="sr-only">Loading projects</span>
                {Array.from({ length: 3 }).map((_, i) => (
                  <div key={i} className="flex items-center gap-2 px-2.5 py-2">
                    <Skeleton announce={false} className="h-3.5 w-3.5 rounded-sm shrink-0" />
                    <Skeleton announce={false} className="h-3.5 w-2/3" />
                  </div>
                ))}
              </div>
            )}

            {!isLoading && isError && (
              <div className="text-xs text-center py-4 space-y-2" role="alert">
                <p className="text-destructive">Couldn't load your projects.</p>
                <Button size="sm" variant="outline" onClick={() => refetch()}>{Verbs.RETRY}</Button>
              </div>
            )}
            {!isLoading && !isError && projects.length === 0 && (
              <p className="text-xs text-muted-foreground text-center py-4">No projects yet. Create one above.</p>
            )}

            <div className="space-y-1">
              {projects.map((proj) => (
                <button
                  key={proj.id}
                  onClick={() => setSelectedProject(proj.id === selectedProject ? null : proj.id)}
                  className={cn(
                    "w-full text-left flex items-center gap-2 px-2.5 py-2 rounded-md text-xs transition-colors",
                    selectedProject === proj.id ? "bg-primary/10 text-primary" : "hover:bg-muted/50"
                  )}
                >
                  <FolderOpen className="w-3.5 h-3.5 flex-shrink-0 text-muted-foreground" />
                  <span className="flex-1 truncate font-medium">{proj.name}</span>
                  <Badge variant="secondary" className="text-[9px] px-1 py-0 h-4">{proj.fileCount} files</Badge>
                  {activeProjectId === proj.id && (
                    <span className="text-[9px] text-primary font-semibold">Active</span>
                  )}
                </button>
              ))}
            </div>
          </div>

          {/* Selected project detail */}
          {currentProject && (
            <div className="px-4 py-3 space-y-3">
              <div className="flex items-center justify-between">
                <p className="text-xs font-semibold truncate flex-1">{currentProject.name}</p>
                <div className="flex items-center gap-1.5 flex-shrink-0">
                  {activeProjectId === currentProject.id ? (
                    <button
                      onClick={() => { onSelectProject(null); }}
                      className="text-micro text-muted-foreground hover:text-foreground flex items-center gap-1"
                    >
                      <X className="w-3 h-3" /> Deactivate
                    </button>
                  ) : (
                    <button
                      onClick={() => { onSelectProject(currentProject.id); }}
                      className="text-micro text-primary hover:underline flex items-center gap-1"
                    >
                      <CheckCircle2 className="w-3 h-3" /> Set as active
                    </button>
                  )}
                  <button aria-label="Delete"
                    onClick={() => deleteMutation.mutate(currentProject.id)}
                    className="text-muted-foreground hover:text-destructive"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>

              {/* File upload zone */}
              <button
                type="button"
                className={cn(
                  "w-full rounded-card border-2 border-dashed p-3 text-center cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2",
                  isDragOver ? "border-primary bg-primary/5" : "border-border hover:border-primary/40"
                )}
                onDragOver={(e) => { e.preventDefault(); setIsDragOver(true); }}
                onDragLeave={() => setIsDragOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setIsDragOver(false);
                  uploadFiles(currentProject.id, Array.from(e.dataTransfer.files));
                }}
                onClick={() => fileInputRef.current?.click()}
                aria-label={`Add files to ${currentProject.name ?? "project"}`}
              >
                {uploadingFor === currentProject.id ? (
                  <Loader2 className="w-4 h-4 animate-spin text-primary mx-auto mb-1" aria-hidden="true" />
                ) : (
                  <Paperclip className="w-4 h-4 text-muted-foreground mx-auto mb-1" aria-hidden="true" />
                )}
                <p className="text-caption text-muted-foreground">
                  {uploadingFor === currentProject.id ? "Uploading…" : "Add files to this project"}
                </p>
              </button>
              <input
                ref={fileInputRef}
                type="file"
                className="sr-only"
                multiple
                accept={PAX_DOCUMENT_ACCEPT}
                onChange={(e) => {
                  uploadFiles(currentProject.id, Array.from(e.target.files ?? []));
                  e.target.value = "";
                }}
                aria-label="Project files"
              />

              {/* Project files list */}
              {projectFilesError && (
                <p className="text-xs text-destructive" role="alert">Couldn't load this project's files.</p>
              )}
              {projectFiles.length > 0 && (
                <div className="space-y-1">
                  <p className="text-caption font-medium text-muted-foreground uppercase tracking-wide">Files</p>
                  {projectFiles.map((f) => (
                    <div key={f.id} className="flex items-center gap-2 px-2 py-1.5 rounded border text-xs">
                      <Paperclip className="w-3 h-3 text-muted-foreground flex-shrink-0" />
                      <span className="flex-1 truncate">{f.fileName}</span>
                      <span className="text-muted-foreground text-micro">{fmtBytes(f.sizeBytes)}</span>
                      <button aria-label={`Remove ${f.fileName}`}
                        onClick={() => deleteFileMutation.mutate({ projectId: currentProject.id, fileId: f.id })}
                        className="text-muted-foreground hover:text-destructive"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}
