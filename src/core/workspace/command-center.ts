import { WorkspaceService } from "./service";
import type {
    WorkspaceDashboard,
} from "./types";

export interface CommandCenterState {
    dashboard: WorkspaceDashboard;
    commandReady: boolean;
    voiceReady: boolean;
    approvalRequired: boolean;
}

export class CommandCenterService {
    constructor(
        private readonly workspace: WorkspaceService,
    ) {}

    snapshot(): CommandCenterState {
        const dashboard =
            this.workspace.dashboard();

        const approvalRequired =
            dashboard.missionQueue.some(
                (mission) =>
                    mission.status ===
                    "WAITING_APPROVAL",
            ) ||
            dashboard.currentMission?.status ===
                "WAITING_APPROVAL";

        return {
            dashboard,
            // No command executor is injected into this service yet.
            commandReady: false,
            voiceReady: false,
            approvalRequired,
        };
    }
}
