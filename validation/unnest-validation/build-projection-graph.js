'use strict';
/**
 * Build a headlight-projection-stage UV operation graph for one projection
 * stage: MeadowProxy GET (source page) -> typed DataMapperTransform node ->
 * BuildComprehension -> WriteRecords. Mirrors the data-mapper compiler's
 * proven node types + State edges; the read is a MeadowProxy GET so the
 * source can be ANY beacon address (filter expression in the path).
 *
 * Transform config is BAKED at registration (Object-typed settings are not
 * template-resolved by UV); SourceBeacon + ReadPath stay parameterized per
 * trigger via OperationState. One registered graph per projection stage.
 *
 * Validation-fixture copy; the canonical builder lives in the platform service at
 * headlight/services/platform_data_operations/source/ProjectionStageGraphBuilder.js.
 *
 * @param {object} pStage - {
 *   Hash, Name,
 *   TransformAction ('unnestrecords'|'maprecords'|'extractrecords'|...),
 *   OperationConfiguration (object - baked),
 *   MapperBeacon, TargetBeacon, TargetConnectionHash, TargetEntity, TargetGUIDName,
 *   Concurrency?, ResetMode?
 * }
 * @return {object} a UV operation definition (POST /Operation body)
 */
function buildProjectionStageGraph(pStage)
{
	const tmpEntity = pStage.TargetEntity;
	const tmpGUIDName = pStage.TargetGUIDName || ('GUID' + tmpEntity);
	const tmpTransformType = 'beacon-datamappertransform-' + String(pStage.TransformAction).toLowerCase();
	return {
		Hash: pStage.Hash,
		Name: pStage.Name || pStage.Hash,
		Description: 'Projection stage: MeadowProxy read -> ' + pStage.TransformAction + ' -> comprehension -> write ' + tmpEntity + '. Authored by the platform service; executed entirely by UV.',
		Tags: [ 'headlight', 'projection-stage' ],
		Version: '1.0.0',
		Graph:
		{
			Nodes:
			[
				{ Hash: 'start', Type: 'start', X: 50, Y: 200, Width: 100, Height: 60, Title: 'Start',
				  Ports: [ { Hash: 'start-eo-out', Direction: 'output', Side: 'right-bottom' } ] },

				{ Hash: 'read', Type: 'beacon-meadowproxy-request', X: 220, Y: 180, Width: 220, Height: 140, Title: 'Read Source Page',
				  Ports:
				  [
					{ Hash: 'read-Trigger', Direction: 'input', Side: 'left-bottom', Label: 'Trigger' },
					{ Hash: 'read-Complete', Direction: 'output', Side: 'right-bottom', Label: 'Complete' },
					{ Hash: 'read-Error', Direction: 'output', Side: 'bottom', Label: 'Error' },
					{ Hash: 'read-so-Body', Direction: 'output', Side: 'right-top', Label: 'Body' }
				  ],
				  Data:
				  {
					AffinityKey: '{~D:Record.Operation.SourceBeacon~}',
					Method: 'GET',
					Path: '{~D:Record.Operation.ReadPath~}',
					Body: '',
					RemoteUser: ''
				  } },

				{ Hash: 'transform', Type: tmpTransformType, X: 480, Y: 180, Width: 220, Height: 140, Title: 'Transform -> ' + tmpEntity,
				  Ports:
				  [
					{ Hash: 'x-ei-Trigger', Direction: 'input', Side: 'left-bottom', Label: 'Trigger' },
					{ Hash: 'x-eo-Complete', Direction: 'output', Side: 'right-bottom', Label: 'Complete' },
					{ Hash: 'x-si-Records', Direction: 'input', Side: 'left-top', Label: 'Records' },
					{ Hash: 'x-so-Result', Direction: 'output', Side: 'right-top', Label: 'Result' }
				  ],
				  Data:
				  {
					OperationConfiguration: JSON.stringify(pStage.OperationConfiguration),
					AffinityKey: pStage.MapperBeacon
				  } },

				{ Hash: 'comprehension', Type: 'beacon-datamappertransform-buildcomprehension', X: 740, Y: 180, Width: 240, Height: 140, Title: 'Comprehend ' + tmpEntity,
				  Ports:
				  [
					{ Hash: 'c-ei-Trigger', Direction: 'input', Side: 'left-bottom', Label: 'Trigger' },
					{ Hash: 'c-eo-Complete', Direction: 'output', Side: 'right-bottom', Label: 'Complete' },
					{ Hash: 'c-si-Records', Direction: 'input', Side: 'left-top', Label: 'Records' },
					{ Hash: 'c-so-Comprehension', Direction: 'output', Side: 'right-top', Label: 'Comprehension' }
				  ],
				  Data:
				  {
					Entity: tmpEntity,
					GUIDField: tmpGUIDName,
					AffinityKey: pStage.MapperBeacon
				  } },

				{ Hash: 'write', Type: 'beacon-datamapperrecords-writerecords', X: 1020, Y: 180, Width: 240, Height: 140, Title: 'Upsert ' + tmpEntity,
				  Ports:
				  [
					{ Hash: 'w-ei-Trigger', Direction: 'input', Side: 'left-bottom', Label: 'Trigger' },
					{ Hash: 'w-eo-Complete', Direction: 'output', Side: 'right-bottom', Label: 'Complete' },
					{ Hash: 'w-si-Comprehension', Direction: 'input', Side: 'left-top', Label: 'Comprehension' }
				  ],
				  Data:
				  {
					TargetBeaconName: pStage.TargetBeacon,
					ConnectionHash: pStage.TargetConnectionHash,
					Entity: tmpEntity,
					GUIDName: tmpGUIDName,
					Concurrency: Math.max(1, Math.min(5, pStage.Concurrency || 1)),
					ResetMode: (pStage.ResetMode === 'Replace') ? 'Replace' : 'Append',
					AffinityKey: pStage.MapperBeacon
				  } },

				{ Hash: 'end', Type: 'end', X: 1300, Y: 220, Width: 100, Height: 60, Title: 'End',
				  Ports: [ { Hash: 'end-ei-in', Direction: 'input', Side: 'left-bottom' } ] },

				{ Hash: 'error-handler', Type: 'error-message', X: 480, Y: 430, Width: 220, Height: 80, Title: 'Error Handler',
				  Ports:
				  [
					{ Hash: 'error-handler-Execute', Direction: 'input', Side: 'left-bottom', Label: 'Execute' },
					{ Hash: 'error-handler-Complete', Direction: 'output', Side: 'right-bottom', Label: 'Complete' }
				  ],
				  Data: { Message: pStage.Hash + ': a stage node failed.' } }
			],
			Connections:
			[
				{ SourceNodeHash: 'start', SourcePortHash: 'start-eo-out', TargetNodeHash: 'read', TargetPortHash: 'read-Trigger' },
				{ SourceNodeHash: 'read', SourcePortHash: 'read-Complete', TargetNodeHash: 'transform', TargetPortHash: 'x-ei-Trigger' },
				{ SourceNodeHash: 'transform', SourcePortHash: 'x-eo-Complete', TargetNodeHash: 'comprehension', TargetPortHash: 'c-ei-Trigger' },
				{ SourceNodeHash: 'comprehension', SourcePortHash: 'c-eo-Complete', TargetNodeHash: 'write', TargetPortHash: 'w-ei-Trigger' },
				{ SourceNodeHash: 'write', SourcePortHash: 'w-eo-Complete', TargetNodeHash: 'end', TargetPortHash: 'end-ei-in' },
				{ SourceNodeHash: 'read', SourcePortHash: 'read-Error', TargetNodeHash: 'error-handler', TargetPortHash: 'error-handler-Execute' },
				{ SourceNodeHash: 'error-handler', SourcePortHash: 'error-handler-Complete', TargetNodeHash: 'end', TargetPortHash: 'end-ei-in' },

				{ SourceNodeHash: 'read', SourcePortHash: 'read-so-Body', TargetNodeHash: 'transform', TargetPortHash: 'x-si-Records', ConnectionType: 'State', Data: { StateKey: 'Records' } },
				{ SourceNodeHash: 'transform', SourcePortHash: 'x-so-Result', TargetNodeHash: 'comprehension', TargetPortHash: 'c-si-Records', ConnectionType: 'State', Data: { StateKey: 'Records' } },
				{ SourceNodeHash: 'comprehension', SourcePortHash: 'c-so-Comprehension', TargetNodeHash: 'write', TargetPortHash: 'w-si-Comprehension', ConnectionType: 'State', Data: { StateKey: 'Comprehension' } }
			],
			ViewState: { PanX: 0, PanY: 0, Zoom: 1 }
		}
	};
}
module.exports = buildProjectionStageGraph;
