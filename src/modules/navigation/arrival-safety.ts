/** A bounded, fresh sample of the actual player's landing surface.
 * Ordinary navigation keeps dry ledge overhangs and shallow wading; a strict
 * dry route requires known dry body cells. These are endpoint checks, not a
 * continuous physics simulation.
 */
import { isSolidSupportBlock, isWaterBlockName } from '../knowledge/index.ts';
import { blockKey, isKnownDryBlock, type NormalizedBlockRecord } from './pathfinder.ts';
import type { NavigationPosition, NavigationWorldState } from './ports.ts';

function water(block: NormalizedBlockRecord | undefined): boolean {
  return block?.known === true && !isKnownDryBlock(block);
}

function solidSurface(block: NormalizedBlockRecord | undefined): boolean {
  return block?.known === true && isSolidSupportBlock(block);
}

function surfaceAtFeet(block: NormalizedBlockRecord | undefined, feetY: number): boolean {
  // standingHeight is a maximum, not a complete collision shape. Ground
  // contact can be on a lower stair tread; don't require equality to maxY.
  return block !== undefined && solidSurface(block) && feetY >= block.y
    && feetY <= block.y + (block.standingHeight ?? 1) + 0.125;
}

function wetVoid(block: NormalizedBlockRecord | undefined): boolean {
  return water(block) && !solidSurface(block);
}

function mapOf(samples: readonly NormalizedBlockRecord[]): Map<string, NormalizedBlockRecord> {
  return new Map(samples.map((b) => [blockKey(b.x,b.y,b.z),b]));
}

const PLAYER_HALF_WIDTH = 0.3;
const FOOT_EPSILON = 0.001;
const EDGE_STABILITY_MARGIN = 0.1;

export function actualLandingPosition(state: NavigationWorldState): NavigationPosition | null {
  return state.actualPosition ?? state.position ?? null;
}

function columns(position: NavigationPosition): NavigationPosition[] {
  const out: NavigationPosition[] = [];
  for (let x=Math.floor(position.x-PLAYER_HALF_WIDTH+FOOT_EPSILON); x<=Math.floor(position.x+PLAYER_HALF_WIDTH-FOOT_EPSILON); x++) {
    for (let z=Math.floor(position.z-PLAYER_HALF_WIDTH+FOOT_EPSILON); z<=Math.floor(position.z+PLAYER_HALF_WIDTH-FOOT_EPSILON); z++) out.push({x,y:0,z});
  }
  return out;
}

export function landingSamplePositions(position: NavigationPosition): NavigationPosition[] {
  const supportY=Math.floor(position.y-FOOT_EPSILON);
  const ys=new Set([supportY-1,supportY,Math.floor(position.y+FOOT_EPSILON),Math.floor(position.y+1.62)]);
  return columns(position).flatMap(({x,z})=>[...ys].map((y)=>({x,y,z})));
}

export interface LandingAssessment {
  readonly ok: boolean;
  readonly wetEdge: boolean;
  readonly reason?: string | undefined;
}

export function assessLanding(state: NavigationWorldState, samples: readonly NormalizedBlockRecord[], dryOnly: boolean): LandingAssessment {
  const p=actualLandingPosition(state);
  if (!p || state.dead===true || state.inLava===true || state.flying===true) return {ok:false,wetEdge:false,reason:'INVALID_LANDING_STATE'};
  const map=mapOf(samples);
  const x=Math.floor(p.x), z=Math.floor(p.z), sy=Math.floor(p.y-FOOT_EPSILON);
  const at=(cx:number,cy:number,cz:number):NormalizedBlockRecord | undefined=>map.get(blockKey(cx,cy,cz));
  const center=at(x,sy,z), below=at(x,sy-1,z);
  const feet=at(x,Math.floor(p.y+FOOT_EPSILON),z), head=at(x,Math.floor(p.y+1.62),z);
  const footprint=columns(p);
  const wetColumns=footprint.filter((c)=>wetVoid(at(c.x,sy,c.z)) || wetVoid(at(c.x,sy-1,c.z)) && !solidSurface(at(c.x,sy,c.z)));
  const wetEdge=wetColumns.length>0;
  // A genuine one-block shallow wade has solid floor below water at feet and
  // a dry head; an air cell over two water blocks is not shallow standing.
  if (!dryOnly && state.inWater===true && state.headInWater!==true && water(feet) && isKnownDryBlock(head)
      && (surfaceAtFeet(center,p.y) || wetVoid(center) && solidSurface(below))) return {ok:true,wetEdge:false};
  if (state.inWater===true || state.headInWater===true || state.onGround!==true)
    return {ok:false,wetEdge,reason:'NOT_DRY_GROUNDED'};
  if (center?.known!==true || feet?.known!==true || head?.known!==true)
    return {ok:false,wetEdge,reason:'LANDING_SAMPLE_INCOMPLETE'};
  if (wetVoid(center) || (water(feet) && feet !== center) || water(head))
    return {ok:false,wetEdge:true,reason:'WET_CENTER_SUPPORT'};
  if (dryOnly) {
    if (state.inWater!==false || !surfaceAtFeet(center,p.y) || !isKnownDryBlock(center) || !isKnownDryBlock(feet) || !isKnownDryBlock(head)
        || footprint.some((c)=>!isKnownDryBlock(at(c.x,sy,c.z))
          || !isKnownDryBlock(at(c.x,Math.floor(p.y+FOOT_EPSILON),c.z))
          || !isKnownDryBlock(at(c.x,Math.floor(p.y+1.62),c.z))))
      return {ok:false,wetEdge,reason:'DRY_STAND_UNCONFIRMED'};
  }
  if (wetEdge) {
    // A stair/slab can have varying collision heights; the reported ground
    // contact and a solid center support are evidence without assuming a full
    // cube. Near a water boundary reject center-overhang and tiny margin.
    if (!surfaceAtFeet(center,p.y) || wetColumns.some((c)=>{
      const dx=Math.max(c.x-p.x,0,p.x-(c.x+1));
      const dz=Math.max(c.z-p.z,0,p.z-(c.z+1));
      return Math.hypot(dx,dz)<EDGE_STABILITY_MARGIN;
    })) return {ok:false,wetEdge:true,reason:'UNSTABLE_WATER_EDGE'};
  }
  // Preserve ordinary dry ledge overhangs: real onGround and known dry
  // samples are authoritative; no full-cell support rule for dry terrain.
  if (!surfaceAtFeet(center,p.y) && !surfaceAtFeet(below,p.y)
      && !footprint.some((c)=>surfaceAtFeet(at(c.x,sy,c.z),p.y) || surfaceAtFeet(at(c.x,sy-1,c.z),p.y)))
    return {ok:false,wetEdge,reason:'LANDING_SUPPORT_UNCONFIRMED'};
  return {ok:true,wetEdge};
}

/** Only reject from preflight where the small observed region proves no dry
 * possible support. A partially loaded sample never proves impossibility.
 */
export function deepWaterPreflightPositions(goal: NavigationPosition, range: number): NavigationPosition[] {
  if (range>0.75) return [];
  const r=range===0?0:range;
  const minY=Math.floor(goal.y-r-FOOT_EPSILON), maxY=range===0?Math.floor(goal.y):Math.floor(goal.y+r-FOOT_EPSILON);
  const result:NavigationPosition[]=[];
  for(let x=Math.floor(goal.x-r);x<=Math.floor(goal.x+r);x++)
    for(let z=Math.floor(goal.z-r);z<=Math.floor(goal.z+r);z++) {
      const dx=Math.max(x-goal.x,0,goal.x-(x+1)),dz=Math.max(z-goal.z,0,goal.z-(z+1));
      if(Math.hypot(dx,dz)>r)continue;
      for(let y=minY-1;y<=maxY;y++)result.push({x,y,z});
    }
  return result;
}

export function hasNoDryDeepWaterArrival(goal: NavigationPosition, positions: readonly NavigationPosition[], samples: readonly NormalizedBlockRecord[]): boolean {
  if (!positions.length) return false;
  const map=mapOf(samples), x=Math.floor(goal.x),z=Math.floor(goal.z), y=Math.floor(goal.y-FOOT_EPSILON);
  const center=map.get(blockKey(x,y,z)), below=map.get(blockKey(x,y-1,z));
  if (center?.known !== true || below?.known !== true || !isWaterBlockName(center.name) || !isWaterBlockName(below.name)) return false;
  // A dry neighboring support, or uncertainty at any possible column, means
  // the ordinary planner must decide; never reject from a partial sample.
  return positions.every((p)=>{
    const b=map.get(blockKey(p.x,p.y,p.z));
    return b?.known === true && (b.isAir || isWaterBlockName(b.name));
  });
}
