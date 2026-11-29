import { useSettings } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { sshAgentTargetSettings } from "../shared/settings";
import {
  parseSshAgentPath,
  targetLabel,
  type ClientTarget,
} from "../shared/target";
import {
  desktopBridgeAvailable,
  desktopBridgePlatform,
  readSshAgentTarget,
} from "./desktop";

// helper 状态只能从桌面桥读取。低频轮询既能覆盖用户打开设置页后才启动 helper 的情况，
// 也不会带来明显的 CPU 开销。
const HELPER_POLL_MS = 2_000;

interface HelperInfo {
  helperId: string;
  target: ClientTarget | null;
}

function helperHint(
  desktopAvailable: boolean,
  helper: HelperInfo | null | undefined,
): string {
  if (!desktopAvailable) return "当前客户端不是 Paseo 桌面应用，无法读取 helper 状态";
  if (helper === undefined) return "正在读取 helper 状态...";
  if (helper === null) return "helper 未运行，请先启动 client-bridge helper";
  if (!helper.target) return "运行中；没有自动发现 ssh-agent";
  return "运行中";
}

function TargetForm({
  initialOverride,
  saving,
  saveError,
  onSave,
}: {
  initialOverride: ClientTarget | null;
  saving: boolean;
  saveError: string | null;
  onSave(target: ClientTarget | null): Promise<boolean>;
}) {
  const [force, setForce] = useState(initialOverride !== null);
  const [draft, setDraft] = useState(
    initialOverride && initialOverride.kind !== "tcp" ? initialOverride.path : "",
  );
  const platform = desktopBridgePlatform();
  const trimmed = draft.trim();
  const parsed = trimmed ? parseSshAgentPath(trimmed, platform) : null;

  return (
    <SettingsCard>
      <SettingsSwitch
        label="强制覆盖目标"
        hint="关闭时使用 helper 自动发现的目标"
        value={force}
        disabled={saving}
        onValueChange={(next) => {
          if (next) {
            setForce(true);
            return;
          }
          // 切回自动时写入 null；保存失败就保持强制状态，避免界面和已保存值不一致。
          void onSave(null).then((ok) => {
            if (ok) setForce(false);
          });
        }}
      />
      {force ? (
        <>
          {initialOverride?.kind === "tcp" ? (
            <SettingsRow
              label="当前覆盖"
              hint={`${targetLabel(initialOverride)}；保存新路径会替换这个 TCP 目标，切回自动即可清除`}
            />
          ) : null}
          <SettingsInput
            label="ssh-agent 路径"
            hint={
              platform === "win32"
                ? "以 \\\\.\\pipe\\ 开头的按命名管道，其余按 Unix socket"
                : "按 Unix socket 处理"
            }
            initialValue={draft}
            placeholder={
              platform === "win32" ? "\\\\.\\pipe\\openssh-ssh-agent" : "/home/you/.ssh/agent.sock"
            }
            disabled={saving}
            onChangeText={setDraft}
          />
          <SettingsAction
            label="覆盖目标"
            actionLabel={saving ? "保存中..." : "保存"}
            error={saveError}
            disabled={!parsed || saving}
            onPress={() => {
              if (!parsed) return;
              void onSave(parsed);
            }}
          />
        </>
      ) : null}
    </SettingsCard>
  );
}

export function SshAgentTargetSettingsScreen() {
  const settings = useSettings(sshAgentTargetSettings);
  const desktopAvailable = desktopBridgeAvailable();
  const helperQuery = useQuery({
    queryKey: ["ssh-agent-bridge", "helper-target"],
    queryFn: readSshAgentTarget,
    enabled: desktopAvailable,
    refetchInterval: HELPER_POLL_MS,
    retry: false,
  });

  if (settings.status === "loading") {
    return (
      <SettingsSection title="ssh-agent 目标">
        <SettingsCard>
          <SettingsRow label="配置加载中..." />
        </SettingsCard>
      </SettingsSection>
    );
  }

  if (settings.status === "error") {
    return (
      <SettingsSection title="ssh-agent 目标">
        <SettingsCard>
          <SettingsRow label="配置读取失败" hint={settings.error} />
        </SettingsCard>
      </SettingsSection>
    );
  }

  if (settings.status === "invalid") {
    return (
      <SettingsSection title="ssh-agent 目标">
        <SettingsCard>
          <SettingsRow label="配置无效" hint={settings.error} />
          <SettingsAction
            label="恢复默认值"
            actionLabel={settings.saving ? "恢复中..." : "恢复"}
            error={settings.saveError}
            disabled={settings.saving}
            onPress={() => {
              void settings.reset();
            }}
          />
        </SettingsCard>
      </SettingsSection>
    );
  }

  const helperId = helperQuery.data?.helperId ?? null;
  const override = helperId ? (settings.values.overrides[helperId] ?? null) : null;

  return (
    <SettingsSection title="ssh-agent 目标">
      <SettingsCard>
        <SettingsRow
          label="Helper 状态"
          hint={helperHint(desktopAvailable, helperQuery.data)}
        />
        {helperQuery.data ? (
          <>
            <SettingsRow label="helperId" hint={helperQuery.data.helperId} />
            <SettingsRow
              label="自动发现目标"
              hint={
                helperQuery.data.target ? targetLabel(helperQuery.data.target) : "未发现"
              }
            />
          </>
        ) : null}
      </SettingsCard>
      {helperId ? (
        <TargetForm
          // helper 变化或其他客户端更新设置时重建表单，避免用旧草稿覆盖新值。
          key={`${helperId}|${settings.revision}`}
          initialOverride={override}
          saving={settings.saving}
          saveError={settings.saveError}
          onSave={(target) =>
            settings.save(
              {
                overrides: {
                  ...settings.values.overrides,
                  [helperId]: target,
                },
              },
              settings.revision,
            )
          }
        />
      ) : (
        <SettingsCard>
          <SettingsRow label="目标覆盖" hint="helper 运行后才能编辑" />
        </SettingsCard>
      )}
    </SettingsSection>
  );
}
