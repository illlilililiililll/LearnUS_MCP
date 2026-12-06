import type { DataRequestCoordinator } from './DataRequestCoordinator.js';

// Normalized values only. Concurrent refreshes share the pending load.
export class MemoryCache {
  private values = new Map<string,{storedAt:number;value:unknown}>();
  private flights = new Map<string,Promise<unknown>>();
  constructor(private readonly options:{metrics?:DataRequestCoordinator;generation?:()=>number;scope?:()=>string|undefined;enabled?:boolean;now?:()=>number;ttl?:()=>number|undefined;refresh?:()=>boolean}={}){}
  private scope(key:string){return `${this.options.scope?.()??''}:${this.options.generation?.()??0}:${key}`;}
  clear():void{this.values.clear();this.flights.clear();}
  invalidate(key:string):void {
    const scoped=this.scope(key);
    this.values.delete(scoped);
    this.flights.delete(scoped);
  }
  async get<T>(key:string, ttl:number, refresh:boolean, load:()=>Promise<T>,cacheIf:(value:T)=>boolean=()=>true):Promise<T> {
    const lifetime=Math.min(this.options.ttl?.()??ttl,ttl,86400000);
    if(this.options.enabled===false||lifetime===0)return load();
    const scoped=this.scope(key),now=this.options.now??Date.now;
    const flight = this.flights.get(scoped); if (flight){this.options.metrics?.coalesced();return structuredClone(await flight) as T;}
    const cached = this.values.get(scoped);
    if (!refresh && !this.options.refresh?.() && cached && cached.storedAt+lifetime > now()){this.options.metrics?.cacheHit(key);return structuredClone(cached.value) as T;}
    this.options.metrics?.cacheMiss();
    const promise = load().then(value=>{
      if(this.flights.get(scoped)===promise&&cacheIf(value)&&this.scope(key)===scoped)
        this.values.set(scoped,{storedAt:now(),value:structuredClone(value)});
      return value;
    });
    this.flights.set(scoped,promise);
    try { return structuredClone(await promise); }
    finally {if(this.flights.get(scoped)===promise)this.flights.delete(scoped);}
  }
}
