import sys; sys.path.insert(0,__file__.rsplit('/',1)[0]); from lib import *
S=sys.argv[1]; pd.set_option('display.width',250); pd.set_option('display.max_columns',40); pd.set_option('display.max_rows',200)
N={False:650000,True:1700000}; MG={False:18.,True:11.}
def prep(T,r):
    T=T[(T['h_'+r]!='open')&(~T.ca)].copy(); T['net']=np.nan
    for i in (False,True):
        q=T.idx==i; T.loc[q,'net']=T.loc[q,'p_'+r]-fees(T[q],r,N[i])
    T['m']=T.net/T.idx.map(MG)*100; T['cyc']=T.exp.dt.strftime('%Y-%m')+np.where(T.idx,'i','s'); return T
def row(T,r):
    if not len(T): return None
    a=boot(T.m,T.exp.dt.strftime('%Y-%m')); return dict(n=len(T),cycles=a[4],mean=a[0],lo=a[1],hi=a[2],p_le0=a[3],win=(T.net>0).mean()*100,itm=T.itm.astype(float).mean()*100,worst=T.m.min(),p5=T.m.quantile(.05),take=(T['h_'+r]=='take').mean()*100,days=T['n_'+r].mean(),credit=(T.ltp/T.spot*100).mean())
if __name__=='__main__':
    for nm in sys.argv[2:] or ['gate','best']:
        T0=pd.read_parquet(f'{S}/r_{nm}.pq'); print('=====',nm,'CA-dropped',T0.ca.sum(),'open',(T0.h_hold=='open').sum())
        for r in ['take50','hold','take50_stop2','take50_stop3']:
            T=prep(T0,r); O=[]
            for i in (False,True):
                for t in ('CE','PE'):
                    q=T[(T.idx==i)&(T.t==t)]
                    for lab,w in [('unseen 2019-Jul26',q[q.d<'2026-08-01']),('Aug-Dec 26',q[q.d>='2026-08-11'])]:
                        z=row(w,r); 
                        if z: O.append(dict(who=('index ' if i else 'stock ')+t,per=lab,**z))
            print('--',r,'(% of margin per trade, after costs)'); print(pd.DataFrame(O).round(2).to_string(index=False))
        T=prep(T0,'take50'); T['y']=T.d.dt.year; print(T.groupby(['idx','t','y']).agg(n=('m','size'),mean=('m','mean'),itm=('itm',lambda v:v.astype(float).mean()*100),worst=('m','min')).round(2).unstack(level=[0,1]).to_string())
