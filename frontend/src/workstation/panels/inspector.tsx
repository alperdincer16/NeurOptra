'use client';
/** Right panel: settings of the active tool, the selected object, results of the surgery, and display options. */
import { useShallow } from 'zustand/react/shallow';
import { useCase } from '../state/case';
import { useStage } from '../state/plan';
import { useView } from '../state/view';
import { MeasurementPanel } from './measurement-panel';
import { MeshProperties } from './mesh-properties';
import { ClipSection, Images3dSection, ImageSettings } from './scene-settings';
import { SegmentPanel } from './segment-panel';
import { ResectionSection, SurgerySummary } from './surgery-summary';
import { ToolSettings } from './tool-settings';
import { TrajectoryPanel } from './trajectory-panel';

export function Inspector() {
  const v = useView(useShallow((s) => ({ mode: s.mode, mesh: s.selectedMesh, trajectory: s.selectedTrajectory, measurement: s.selectedMeasurement })));
  const stage = useStage();
  const mesh = useCase((s) => s.meshes.find((m) => m.id === v.mesh));
  const object = stage.objects.find((o) => o.mesh_id === v.mesh);
  const trajectory = stage.trajectories.find((t) => t.id === v.trajectory);
  const measurement = stage.measurements.find((m) => m.id === v.measurement);
  return (
    <div className="scroll-slim h-full overflow-y-auto bg-surface">
      {v.mode === 'segment' ? <SegmentPanel /> : (
        <>
          <ToolSettings />
          {measurement && <MeasurementPanel key={measurement.id} measurement={measurement} />}
          {trajectory && <TrajectoryPanel key={trajectory.id} trajectory={trajectory} />}
          {mesh && object && <MeshProperties key={mesh.id} mesh={mesh} object={object} />}
          {v.mode === 'surgery' ? <SurgerySummary /> : v.mode === 'review' && stage.operations.length > 0 && <ResectionSection />}
        </>
      )}
      <ImageSettings />
      {v.mode !== 'segment' && <ClipSection />}
      {v.mode !== 'segment' && <Images3dSection />}
    </div>
  );
}
