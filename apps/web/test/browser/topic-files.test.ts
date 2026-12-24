import {expect, test} from "bun:test";
import {DeskTopic, DiscussionPage, type KnowledgeDocument} from "@lumio/schema";
import {topicFiles, exportTopic, trashSelected, pack} from "../../src/client/desk/topic-files.ts";

const key = (kind:string, n:number) => kind+"_"+String(n).padStart(26,"0");
const home=key("idea",1), other=key("idea",2);
const topic=DeskTopic.parse({id:key("desk",1),home,scope:"",title:"实验",watching:[],excluded:[]});
const when="2026-12-23T00:00:00Z";
const token="sk-"+"x".repeat(32);
const item=(n:number,content:string) => ({desk:topic.id,request_id:"synthetic-request-"+n,
  turn:key("turn",n), question:{id:key("amsg",n),content,created:when}, status:"done"});
const messages=async()=>topicFiles({
  async discussion(q) {
    expect(q.desk).toBe(topic.id);
    return DiscussionPage.parse(q.before ? {items:[item(1,"First")]} : {
      before:key("turn",2),items:[{...item(2,"Unrelated"),linked_desk:key("desk",3)},item(3,token)],
      utterances:[{id:key("job",3),job:key("job",3),request_id:"synthetic-request-3",
        created:when,content:"Saved",typst:{note:other,pdf:key("art",3),zip:key("art",4)}}],
    });
  },
  async messageNotes(id) {expect(id).not.toBe(key("amsg",2));return [];},
  async knowledgeDocument(id) {
    return {revision:"sample",document:{note:{title:id},body:"方法",frontmatter:{}}} as KnowledgeDocument;
  },
},key("conv",1),topic,[],[]);

test("topic export isolates desk origins across pages, redacts text and includes both files", async()=>{
  const snapshot=await messages();
  const tar=await exportTopic({async artifactContent(id){return new Response(id);}},topic,snapshot);
  const files=await new Bun.Archive(await tar.arrayBuffer()).files();
  expect(files.size).toBe(6);
  expect(await files.get(key("art",3)+".pdf")!.text()).toBe(key("art",3));
  expect(await files.get(key("art",4)+".zip")!.text()).toBe(key("art",4));
  const chat=await files.get("discussion.md")!.text();
  expect(chat).toContain("实验");
  expect(chat).not.toContain(token);
  expect(chat).not.toContain("Unrelated");
  expect(chat.indexOf("First")).toBeLessThan(chat.indexOf("Saved"));
  expect(await files.get(other+".md")!.text()).toContain("方法");
  expect(()=>pack(new Map([["../x.md",new Blob()]]))).toThrow();
});
test("cleanup uses displayed revisions, protects home and leaves unchecked notes alone",async()=>{
  const snapshot=await messages();
  const removed:string[]=[];
  const client={
    async workCommand():Promise<never>{throw Error("unexpected task");},
    async deleteNote(id:string, args:{expected_revision:string}):Promise<never>{
      removed.push(id);
      expect(args.expected_revision).toBe("sample");
      throw Error("conflict");
    }
  };
  await trashSelected(client,snapshot,new Set([home]));
  expect(removed).toEqual([]);
  await expect(trashSelected(client,snapshot,new Set([other]))).rejects.toThrow("conflict");
  expect(removed).toEqual([other]);
});
