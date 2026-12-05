import { useCallback, useEffect, useRef, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { Builder } from "@/components/builder/Builder";
import { Button } from "@/components/ui/button";
import { SidebarTrigger } from "@/components/ui/sidebar";
import { BookmarkPlus, Check, CircleDot, Loader2, MapPin, Rocket, Save, MessageSquare } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { DeploymentChecklistPanel } from "@/components/systemmind/DeploymentChecklistPanel";
import { toast } from "sonner";
import { useBuilderStore } from "@/lib/builder/store";
import { SaveAsTemplateDialog } from "@/components/builder/SaveAsTemplateDialog";
import { BuilderVersionMenu } from "@/components/builder/BuilderVersionMenu";
import { AGENT_CHANGED_ELSEWHERE, upsertMyAgent } from "@/lib/agents/agents.functions";
import { useOpenAgentInBuilder } from "@/components/agents/useOpenAgentInBuilder";
import { cn } from "@/lib/utils";
import { restartTour } from "@/components/onboarding/useOnboarding";
import { useRelativeTime } from "@/lib/use-relative-time";

export const Route = createFileRoute("/_authenticated/builder")({
  validateSearch: (search: Record<string, unknown>): { new?: "1" } => ({
    new: search.new === "1" || search.new === 1 ? ("1" as const) : undefined,
  }),
  head: () => ({
    meta: [
      { title: "Builder — Webee" },
      {
        name: "description",
        content: "Full-screen Webespoke AI script flow builder with JSON import and export.",
      },
    ],
  }),
  component: BuilderPage,
});


function BuilderPage() {
  const { new: newAgent } = Route.useSearch();
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);

  useEffect(() => {
    if (newAgent === "1") {
      const store = useBuilderStore.getState();
      const voiceProvider = store.settings.voiceProvider;
      store.clearAll();
      if (voiceProvider) {
        store.setSettings({ voiceProvider } as Parameters<typeof store.setSettings>[0]);
      }
    }
  }, [newAgent]);
  const [lastSavedAt, setLastSavedAt] = useState<number | null>(null);
  const [saveTemplateOpen, setSaveTemplateOpen] = useState(false);
  const [deployChecklistOpen, setDeployChecklistOpen] = useState(false);
  const savedRelTime = useRelativeTime(lastSavedAt, { short: true, fallback: "Not saved" });
  const saveAgent = useServerFn(upsertMyAgent);
  // Set when a save was refused because the agent changed elsewhere; auto-save waits for a reload.
  const conflictRef = useRef(false);
  const { open: openAgent } = useOpenAgentInBuilder();
  // A newer version loaded (Reload, or our own save) ends the pause.
  const agentVersion = useBuilderStore((s) => s.agentVersion);
  useEffect(() => {
    conflictRef.current = false;
  }, [agentVersion]);
  const currentAgentRowId = useBuilderStore((s) => s.currentAgentRowId);
  const channelType = useBuilderStore((s) => s.settings.channelType);
  const isDirty = useBuilderStore((s) => s.isDirty);
  const editRevision = useBuilderStore((s) => s.editRevision);

  const handleSave = useCallback(
    async (opts?: { silent?: boolean }) => {
      if (savingRef.current) return;
      const s = useBuilderStore.getState();
      savingRef.current = true;
      setSaving(true);
      const revisionAtStart = s.editRevision;
      try {
        await s.recordFlowVersion(opts?.silent ? "Autosave" : "Saved");
        const snap = useBuilderStore.getState();
        const sentAgentId = (snap.settings as { agentId?: string }).agentId ?? null;
        const { id, retellAgentId, updatedAt } = await saveAgent({
          data: {
            id: snap.currentAgentRowId ?? undefined,
            retellAgentId: (snap.settings as { agentId?: string }).agentId ?? null,
            name: snap.settings.agentName || "Untitled agent",
            flowData: { nodes: snap.nodes, edges: snap.edges } as never,
            settings: snap.settings as never,
            variables: snap.variables as never,
            costSeconds: snap.testCallTotalSec,
            expectedUpdatedAt: snap.currentAgentRowId ? snap.agentVersion : null,
          },
        });
        conflictRef.current = false;
        const latest = useBuilderStore.getState();
        // Adopt the saved row's id — new, or replacing a stale id the server could not find —
        // unless the user has switched to another agent while this save was in flight.
        const sentId = snap.currentAgentRowId ?? null;
        if (latest.currentAgentRowId === sentId && id !== sentId) latest.setCurrentAgentRowId(id);
        // The server dropped an agent id that belongs to another agent: forget it here too (without
        // marking the flow edited), so a later deploy can't target that other agent.
        if (latest.currentAgentRowId === id && retellAgentId !== sentAgentId) {
          useBuilderStore.setState((st) => ({
            settings: { ...st.settings, agentId: retellAgentId ?? undefined },
          }));
        }
        if (latest.currentAgentRowId === id && updatedAt) latest.setAgentVersion(updatedAt);
        if (latest.editRevision === revisionAtStart) latest.bumpSaveVersion();
        setLastSavedAt(Date.now());
        if (!opts?.silent) {
          toast.success("Agent saved", { description: s.settings.agentName });
        }
      } catch (e) {
        const message = (e as Error).message ?? "";
        if (message.includes(AGENT_CHANGED_ELSEWHERE)) {
          // Stop auto-saving over the newer version until the user decides.
          conflictRef.current = true;
          const agentId = useBuilderStore.getState().currentAgentRowId;
          toast.error("This agent was changed somewhere else", {
            id: "agent-changed-elsewhere",
            duration: Infinity,
            description: "Reload to get the latest version. Your edits here weren't saved, so nothing was overwritten.",
            action: agentId ? { label: "Reload", onClick: () => void openAgent(agentId) } : undefined,
          });
        } else {
          toast.error("Save failed", { description: message });
        }
      } finally {
        savingRef.current = false;
        setSaving(false);
      }
    },
    [saveAgent],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "s" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        if (!savingRef.current) void handleSave();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [handleSave]);

  useEffect(() => {
    if (!isDirty || !currentAgentRowId || conflictRef.current) return;
    const t = window.setTimeout(() => {
      void handleSave({ silent: true });
    }, 3000);
    return () => window.clearTimeout(t);
  }, [isDirty, editRevision, currentAgentRowId, handleSave]);

  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (!useBuilderStore.getState().isDirty) return;
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, []);

  const status = isDirty ? "Unsaved" : currentAgentRowId ? "Saved" : "Draft";
  const statusTone = isDirty ? "text-amber-400" : currentAgentRowId ? "text-emerald-400" : "text-amber-400";

  const leading = (
    <div className="flex items-center gap-2 pl-1">
      <span
        className={cn(
          "inline-flex items-center gap-1 rounded-full border border-border dark:border-white/[0.06] bg-muted/20 dark:bg-white/[0.03] px-1.5 py-0.5 text-[10px] font-medium",
          statusTone,
        )}
      >
        <CircleDot className="h-2.5 w-2.5" />
        {status}
      </span>
      <span className="hidden items-center gap-1 text-[10px] text-muted-foreground md:inline-flex">
        {saving ? (
          <>
            <Loader2 className="h-3 w-3 animate-spin" />
            Saving…
          </>
        ) : (
          <>
            <Check className="h-3 w-3 opacity-60" />
            {savedRelTime}
          </>
        )}
      </span>
    </div>
  );

  const trailing = (
    <div className="flex items-center gap-0.5 rounded-md border border-border dark:border-white/[0.05] bg-muted/20 dark:bg-white/[0.02] px-1 py-0.5">
      <Button
        size="sm"
        variant="ghost"
        onClick={() => { restartTour(); }}
        title="Start walkthrough tour"
        className="!h-8 !w-8 !p-0 text-muted-foreground/60 hover:text-foreground"
      >
        <MapPin className="h-3.5 w-3.5" />
      </Button>
      <div className="h-3.5 w-px bg-muted/40 dark:bg-white/[0.07] mx-0.5" />
      <Button
        size="sm"
        variant="ghost"
        onClick={() => setSaveTemplateOpen(true)}
        title="Save as template"
        className="!h-8 !w-8 !p-0 text-muted-foreground/60 hover:text-foreground"
      >
        <BookmarkPlus />
      </Button>
      {currentAgentRowId && (
        <>
          <div className="h-3.5 w-px bg-muted/40 dark:bg-white/[0.07] mx-0.5" />
          <Button
            size="sm"
            variant="ghost"
            onClick={() => setDeployChecklistOpen(true)}
            title="Guided deployment checklist"
            data-testid="button-deploy-checklist"
            className="!h-8 !w-8 !p-0 text-muted-foreground/60 hover:text-foreground"
          >
            <Rocket className="h-3.5 w-3.5" />
          </Button>
        </>
      )}
      <div className="h-3.5 w-px bg-muted/40 dark:bg-white/[0.07] mx-0.5" />
      <BuilderVersionMenu />
      <div className="h-3.5 w-px bg-muted/40 dark:bg-white/[0.07] mx-0.5" />
      <div data-tour="save-btn" style={{ display: "inline-flex" }}>
        {channelType === "whatsapp" ? (
          <Button
            size="sm"
            onClick={() => void handleSave()}
            disabled={saving}
            title="Save & activate on WhatsApp (⌘S)"
            className="!h-8 gap-1.5 px-3 text-[11px] font-semibold bg-green-600 hover:bg-green-500 text-white border-0"
          >
            {saving ? (
              <Loader2 className="h-3 w-3 animate-spin" />
            ) : (
              <MessageSquare className="h-3 w-3" />
            )}
            {saving ? "Saving…" : "Save & Activate"}
          </Button>
        ) : (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => void handleSave()}
            disabled={saving}
            title="Save agent (⌘S)"
            className={cn(
              "!h-8 gap-1 px-2.5 text-[11px] font-medium hover:bg-muted/40 dark:hover:bg-white/[0.06]",
              isDirty
                ? "text-amber-300 hover:text-amber-200"
                : "text-muted-foreground/70 hover:text-foreground",
            )}
          >
            {saving ? (
              <Loader2 className="h-3 w-3 animate-spin" />
            ) : (
              <Save className="h-3 w-3" />
            )}
            Save
          </Button>
        )}
      </div>
    </div>
  );

  return (
    <div className="flex h-screen flex-col bg-transparent">
      <Builder
        heightClass="h-full rounded-none border-0 bg-transparent shadow-none"
        toolbarStart={<SidebarTrigger className="!h-7 !w-7 !p-0" />}
        toolbarLeading={leading}
        toolbarTrailing={trailing}
      />
      <SaveAsTemplateDialog open={saveTemplateOpen} onOpenChange={setSaveTemplateOpen} />
      <Dialog open={deployChecklistOpen} onOpenChange={setDeployChecklistOpen}>
        <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Guided deployment</DialogTitle>
            <DialogDescription>
              SystemMind tracks this agent&apos;s path to going live. Billing and live-affecting
              steps always need your approval.
            </DialogDescription>
          </DialogHeader>
          {currentAgentRowId && <DeploymentChecklistPanel agentId={currentAgentRowId} />}
        </DialogContent>
      </Dialog>
    </div>
  );
}
