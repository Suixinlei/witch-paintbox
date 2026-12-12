import type { RisuApi } from "./api";
const academy = "c699b607-5be7-4a2f-9749-8304a53b3231";
const nier = "d84a407e-c810-4ca8-8bed-0b7851606c24";
export const usesMvu = (cardId: string | undefined) => cardId === academy || cardId === nier;
export type FloorRef = {chatId:string;characterIndex:number;chatIndex:number;index:number;messageId:string};
type Response = {request:string;state?:Record<string,unknown>;settled?:boolean;error?:string};
const pending = new Map<string,(value:Response)=>void>();
let ready:Promise<void>|undefined;
export async function readFloor(api:Pick<RisuApi,"postPluginChannelMessage"|"addPluginChannelListener">, cardId:string, floor:FloorRef, raw:string){
 if(!api.addPluginChannelListener||!api.postPluginChannelMessage)throw Error("宿主不支持变量插件通信");
 ready??=api.addPluginChannelListener("mvu.floorResult",(v,meta)=>{if(meta.sender==="variable_panel")pending.get(v.request)?.(v)});
 await ready;
 const request=crypto.randomUUID(),at=raw.lastIndexOf("<UpdateVariable>"),patch=at<0?null:raw.slice(at).match(/^<UpdateVariable>\s*<Analysis>[\s\S]*?<\/Analysis>\s*<JSONPatch>([\s\S]*?)<\/JSONPatch>\s*<\/UpdateVariable>/)?.[1]??null;
 let timer: ReturnType<typeof setTimeout>|undefined;
 try{
 const result=new Promise<Response>((resolve,reject)=>{pending.set(request,resolve);timer=setTimeout(()=>reject(Error("变量插件未返回目标楼状态，请检查插件是否启用")),15000)});
 await api.postPluginChannelMessage("variable_panel","mvu.readFloor",{...floor,cardId,patch,request});
 const v=await result;if(v.error||!v.state)throw Error(v.error||"缺少楼层状态");
 return {state:v.state,settled:v.settled===true}
 }finally{clearTimeout(timer);pending.delete(request)}
}
