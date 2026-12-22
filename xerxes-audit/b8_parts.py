# which parts earn their place: held-to-expiry P&L for EVERY scored strike (4m rows), 2.5% slippage, fees; then matched controls
import sys; sys.path.insert(0,__file__.rsplit('/',1)[0]); from lib import *
S=sys.argv[1]; x=scored(S); px=pd.read_parquet(S+'/b_px.pq').drop_duplicates(['sym','d']); pd.set_option('display.width',220); pd.set_option('display.max_rows',300)
px['d']=px.d.astype('datetime64[us]'); x['d']=x.d.astype('datetime64[us]'); x['exp']=x.exp.astype('datetime64[us]')
x=x.merge(px[['sym','d','cf']],on=['sym','d'],how='left').merge(px[['sym','d','ac']].rename(columns={'d':'exp'}),on=['sym','exp'],how='left'); x['sx']=x.ac/x.cf
x=x[x.sx.notna()&(x.vol>0)&(x.d<'2026-08-01')]; sg=np.where(x.t=='CE',1,-1); x['intr']=np.maximum(sg*(x.sx-x.k),0); N=np.where(x.idx,1700000,650000)
x['fee']=(20*(1+(x.intr>0))*1.18)/N*100+x.ptc*.0015+x.ptc*.00042; x['net']=(x.ltp*.975-x.intr)/x.spot*100-x.fee; x['m']=x.net/np.where(x.idx,11,18)*100; x['ym']=x.exp.dt.strftime('%Y-%m'); x['itm']=x.intr>0
x[['d','sym','exp','k','t','idx','dte','conv','convD','cush','rom','ptc','disp','rk','net','m','ym','itm','spot','ltp','vol','lot','iv','sf','delta','tail','edge','pop','vs']].to_parquet(S+'/hold.pq')
def tab(q,by,lab):
    o=[]
    for k,g in q.groupby(by,observed=True):
        if len(g)<30: continue
        a=boot(g.m,g.ym,1500); o.append((str(k),len(g),a[4],a[0],a[1],a[2],g.net.sum()/g.ptc.sum()*100,g.itm.mean()*100,g.m.quantile(.01)))
    print(f'-- {lab}'); print(pd.DataFrame(o,columns='bin n cycles mean lo hi kept% itm% p1'.split()).round(2).to_string(index=False),flush=True)
def fst(q): return q.sort_values('d',kind='stable').drop_duplicates(['sym','exp','k','t'])
for i,(c,b,r,dl,dh) in {False:(65,1.2,3,5,20),True:(40,1.5,2,7,16)}.items():
    for t in ('CE','PE'):
        q=x[(x.idx==i)&(x.t==t)&x.dte.between(dl,dh)]; n=('INDEX ' if i else 'STOCK ')+t; print('\n#####',n,'(held to expiry, unseen years)')
        z=fst(q[q.cush>=b]); tab(z,z.idx,'baseline: any traded strike at the cushion/days of the rules, no conviction, no ROM')
        w=fst(q[(q.cush>=b)&(q.conv>=c)&(q.rom>=r)]); tab(w,w.idx,'the rules')
        tab(fst(q[(q.cush>=b)&(q.rom>=r)]).assign(a=1),'a','cushion+ROM only (no conviction)')
        tab(fst(q[(q.cush>=b)&(q.conv>=c)]).assign(a=1),'a','cushion+conviction only (no ROM)')
        s=fst(q[(q.cush>=b)&(q.rom>=r)]); tab(s,pd.cut(s.conv,[0,40,50,60,65,70,75,101],right=False),'conviction, at rule cushion and ROM')
        s=q[(q.conv>=c)&(q.rom>=r)]; s=s.assign(cb=pd.cut(s.cush,[0,.8,1,1.2,1.35,1.5,1.75,2,4],right=False)).sort_values('d').drop_duplicates(['sym','exp','k','t','cb']); tab(s,'cb','cushion, at rule conviction and ROM')
        s=fst(q[(q.cush>=b)&(q.conv>=c)]); tab(s,pd.cut(s.rom,[0,1,2,3,4,5,7,50],right=False),'ROM, at rule cushion and conviction')
        s=x[(x.idx==i)&(x.t==t)&(x.cush>=b)&(x.rom>=r)&(x.conv>=c)]; s=s.assign(db=pd.cut(s.dte,[1,4,7,10,14,20,28,41],right=True)).sort_values('d').drop_duplicates(['sym','exp','k','t','db']); tab(s,'db','days to expiry, other rules on')
