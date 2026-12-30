import { useEffect, useState, type MutableRefObject } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { queryClient, apiRequest } from "@/lib/queryClient";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { useToast } from "@/hooks/use-toast";
import { ChevronDown, Plus, Star, Trash2, Settings, Eye, EyeOff, Check } from "lucide-react";
import type { SavedView, CustomFieldEntityType } from "@shared/schema";
import { Verbs } from "@/lib/labels";

/** `mayChange`: the server lets only a view's maker delete it, so only they are offered it. */
type ListedView = SavedView & { mayChange?: boolean };

interface SavedViewsSelectorProps {
  entityType: CustomFieldEntityType;
  currentFilters?: Record<string, any>;
  currentSort?: { field: string; order: "asc" | "desc" };
  visibleColumns?: string[];
  allColumns?: { key: string; label: string }[];
  onApplyView: (view: SavedView) => void;
  onColumnsChange?: (columns: string[]) => void;
  /**
   * False until this visit's opening filter is settled. The page owns it (a
   * ref, not state here) because the selector can mount more than once in a
   * visit, and a default applied twice would undo what the person chose since.
   * A page opened by a link that already filters it starts this at true.
   */
  openingFilterSettled: MutableRefObject<boolean>;
}

/** The filters that narrow the list: "all", blank and missing narrow nothing. */
function activeFilters(entries: [string, unknown][]): Map<string, string> {
  return new Map(
    entries
      .filter(([, v]) => v !== "" && v !== null && v !== undefined && v !== "all")
      .map(([field, v]) => [field, String(v)]),
  );
}

/** Is the list on screen filtered and sorted exactly as this view says? */
function viewIsApplied(
  view: SavedView,
  current: Map<string, string>,
  sort: { field: string; order: "asc" | "desc" } | undefined,
): boolean {
  const wanted = activeFilters((view.filters ?? []).map((f) => [f.field, f.value]));
  if (wanted.size !== current.size) return false;
  for (const [field, value] of wanted) if (current.get(field) !== value) return false;
  if ((view.sortBy ?? null) !== (sort?.field ?? null)) return false;
  return !sort || view.sortOrder === sort.order;
}

export function SavedViewsSelector({
  entityType,
  currentFilters = {},
  currentSort,
  visibleColumns = [],
  allColumns = [],
  onApplyView,
  onColumnsChange,
  openingFilterSettled,
}: SavedViewsSelectorProps) {
  const { toast } = useToast();
  const [isSaveDialogOpen, setIsSaveDialogOpen] = useState(false);
  const [newViewName, setNewViewName] = useState("");
  const [isShared, setIsShared] = useState(false);
  const storageKey = `savedView:${entityType}`;
  const [selectedViewId, setSelectedViewId] = useState<number | null>(() => {
    try {
      const raw = localStorage.getItem(storageKey);
      return raw ? Number(raw) : null;
    } catch {
      return null;
    }
  });

  const { data: views = [], isSuccess: viewsLoaded } = useQuery<ListedView[]>({
    queryKey: ["/api/saved-views", entityType],
    queryFn: async () => {
      const res = await fetch(`/api/saved-views?entityType=${entityType}`);
      if (!res.ok) throw new Error("Failed to load saved views");
      return res.json();
    },
  });

  const createMutation = useMutation({
    mutationFn: async (data: { name: string; isShared: boolean }) => {
      const filters = Object.entries(currentFilters)
        .filter(([_, v]) => v !== "" && v !== null && v !== undefined)
        .map(([field, value]) => ({
          field,
          operator: "equals",
          value,
        }));

      return apiRequest("POST", "/api/saved-views", {
        entityType,
        name: data.name,
        filters: filters.length > 0 ? filters : null,
        sortBy: currentSort?.field || null,
        sortOrder: currentSort?.order || "desc",
        columns: visibleColumns.length > 0 ? visibleColumns : null,
        isShared: data.isShared,
      });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/saved-views", entityType] });
      toast({ title: "View saved successfully" });
      setIsSaveDialogOpen(false);
      setNewViewName("");
      setIsShared(false);
    },
    onError: (err: Error) => {
      toast({ title: "Couldn't save view", description: `${err.message} — your draft name and filters are preserved.`, variant: "destructive" });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: async (id: number) => {
      return apiRequest("DELETE", `/api/saved-views/${id}`);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/saved-views", entityType] });
      toast({ title: "View deleted" });
      if (selectedViewId) {
        setSelectedViewId(null);
      }
    },
    onError: (err: Error) => {
      toast({ title: "Couldn't delete view", description: `${err.message} — the view still exists.`, variant: "destructive" });
    },
  });

  const setDefaultMutation = useMutation({
    mutationFn: async (id: number) => {
      return apiRequest("POST", `/api/saved-views/${id}/set-default`);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/saved-views", entityType] });
      toast({ title: "Default view updated" });
    },
    onError: (err: Error) => {
      toast({ title: "Couldn't set default view", description: `${err.message} — the previous default is unchanged.`, variant: "destructive" });
    },
  });

  const handleApplyView = (view: SavedView) => {
    setSelectedViewId(view.id);
    try { localStorage.setItem(storageKey, String(view.id)); } catch {}
    onApplyView(view);
  };

  const handleSaveView = () => {
    if (!newViewName.trim()) return;
    createMutation.mutate({ name: newViewName.trim(), isShared });
  };

  const toggleColumn = (columnKey: string) => {
    if (!onColumnsChange) return;
    const newColumns = visibleColumns.includes(columnKey)
      ? visibleColumns.filter((c) => c !== columnKey)
      : [...visibleColumns, columnKey];
    onColumnsChange(newColumns);
  };

  const current = activeFilters(Object.entries(currentFilters));
  const unfiltered = current.size === 0 && !currentSort;
  const selectedView = views.find((v) => v.id === selectedViewId);
  // The button names a view only while the list is really filtered that way.
  // It used to name the remembered view, or the default, over an unfiltered list.
  const appliedView = selectedView && viewIsApplied(selectedView, current, currentSort) ? selectedView : undefined;

  // Their own default wins over the team's.
  const defaultView = views.find((v) => v.isDefault && v.createdBy && !v.isShared) ?? views.find((v) => v.isDefault);

  // The default view filters the list when the list opens, once per visit, and
  // never over a filter that is already on.
  useEffect(() => {
    if (openingFilterSettled.current || !viewsLoaded) return;
    openingFilterSettled.current = true;
    if (defaultView && unfiltered) handleApplyView(defaultView);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewsLoaded]);

  return (
    <div className="flex items-center gap-2 flex-wrap">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="outline" className="gap-2" data-testid="button-saved-views">
            {appliedView ? (
              <>
                {appliedView.name}
                {appliedView.id === defaultView?.id && <Star className="w-3 h-3 text-acr-warn fill-acr-warn" aria-hidden="true" />}
              </>
            ) : (
              <>
                {unfiltered ? "All" : "Saved views"}
              </>
            )}
            <ChevronDown className="w-4 h-4" aria-hidden="true" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-56">
          <DropdownMenuItem
            onClick={() => {
              setSelectedViewId(null);
              try { localStorage.removeItem(storageKey); } catch {}
              onApplyView({
                id: 0,
                organizationId: 0,
                entityType,
                name: "All",
                filters: null,
                sortBy: null,
                sortOrder: "desc",
                columns: null,
                isDefault: false,
                isShared: false,
                createdBy: null,
                createdAt: null,
                updatedAt: null,
              });
            }}
            data-testid="dropdown-view-all"
          >
            <Eye className="w-4 h-4 mr-2" aria-hidden="true" />
            All {entityType}s
          </DropdownMenuItem>
          {views.length > 0 && <DropdownMenuSeparator />}
          {views.map((view) => (
            <DropdownMenuItem
              key={view.id}
              className="flex items-center justify-between gap-2"
              onClick={() => handleApplyView(view)}
              data-testid={`dropdown-view-${view.id}`}
            >
              <div className="flex items-center gap-2">
                {view.id === defaultView?.id && <Star className="w-3 h-3 text-acr-warn fill-acr-warn" aria-hidden="true" />}
                {view.name}
                {view.isShared && <Badge variant="secondary" className="text-xs">Shared</Badge>}
              </div>
              {appliedView?.id === view.id && <Check className="w-4 h-4" />}
            </DropdownMenuItem>
          ))}
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={() => setIsSaveDialogOpen(true)} data-testid="dropdown-save-view">
            <Plus className="w-4 h-4 mr-2" aria-hidden="true" />
            Save current view
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      {selectedView && selectedView.id > 0 && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" aria-label={`Actions for the view ${selectedView.name}`} data-testid="button-view-actions">
              <Settings className="w-4 h-4" aria-hidden="true" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            <DropdownMenuItem
              onClick={() => setDefaultMutation.mutate(selectedView.id)}
              disabled={selectedView.id === defaultView?.id}
              data-testid="button-set-default-view"
            >
              <Star className="w-4 h-4 mr-2" aria-hidden="true" />
              Set “{selectedView.name}” as default
            </DropdownMenuItem>
            {selectedView.mayChange && (
              <DropdownMenuItem
                className="text-destructive"
                onClick={() => deleteMutation.mutate(selectedView.id)}
                data-testid="button-delete-view"
              >
                <Trash2 className="w-4 h-4 mr-2" aria-hidden="true" />
                Delete “{selectedView.name}”
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}

      {allColumns.length > 0 && onColumnsChange && (
        <Popover>
          <PopoverTrigger asChild>
            <Button variant="outline" size="sm" className="gap-2" data-testid="button-column-visibility">
              <Eye className="w-4 h-4" aria-hidden="true" />
              Columns
            </Button>
          </PopoverTrigger>
          <PopoverContent align="start" className="w-56">
            <div className="space-y-2">
              <h3 className="text-sm font-medium">Visible columns</h3>
              {allColumns.map((column) => (
                <div key={column.key} className="flex items-center space-x-2">
                  <Checkbox
                    id={`column-${column.key}`}
                    checked={visibleColumns.includes(column.key)}
                    onCheckedChange={() => toggleColumn(column.key)}
                    data-testid={`checkbox-column-${column.key}`}
                  />
                  <Label htmlFor={`column-${column.key}`} className="text-sm font-normal">
                    {column.label}
                  </Label>
                </div>
              ))}
            </div>
          </PopoverContent>
        </Popover>
      )}

      <Dialog open={isSaveDialogOpen} onOpenChange={setIsSaveDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Save view</DialogTitle>
            <DialogDescription>
              Save the current filters, sort order, and column visibility as a reusable view.
            </DialogDescription>
          </DialogHeader>
          <form
            id="save-view-form"
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              if (newViewName.trim() && !createMutation.isPending) handleSaveView();
            }}
          >
            <div className="space-y-2">
              <Label htmlFor="viewName">View name</Label>
              <Input
                id="viewName"
                value={newViewName}
                onChange={(e) => setNewViewName(e.target.value)}
                placeholder="e.g., Hot leads, Active properties"
                autoCapitalize="sentences"
                required
                data-testid="input-view-name"
              />
            </div>
            <div className="flex items-center space-x-2">
              <Checkbox
                id="isShared"
                checked={isShared}
                onCheckedChange={(checked) => setIsShared(!!checked)}
                data-testid="checkbox-is-shared"
              />
              <Label htmlFor="isShared" className="text-sm font-normal">
                Share with team members
              </Label>
            </div>
          </form>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setIsSaveDialogOpen(false)} data-testid="button-cancel-save">
              {Verbs.CANCEL}
            </Button>
            <Button
              type="submit"
              form="save-view-form"
              disabled={!newViewName.trim() || createMutation.isPending}
              data-testid="button-confirm-save"
            >
              Save view
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
